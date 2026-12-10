import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { lstatSync, mkdirSync, opendirSync, realpathSync, statSync, createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { MODES, clearDetectCache, loginSpec } from './registry.js';
import { listModels } from './models.js';
import { NETWORK_BEHAVIOR } from './network.js';
import { probeSandbox } from './sandbox/probe.js';
import { resolveSandboxPolicy } from './sandbox/policy.js';
import { defaultMcpClient } from './mcp-permissions.js';
import { readMaterialText, resolveMaterialFile } from './materials.js';
import { HIGH_PRIVILEGE_ENV } from './runner.js';
import {
  HttpError,
  SECURITY_HEADERS,
  authorizeCwd,
  hostAllowed,
  originAllowed,
} from './security.js';
import { MAX_UPLOAD_BYTES, handleUpload } from './uploads.js';
import { collectWorkspace } from './workspace.js';
import {
  buildProjectBundle,
  buildRunBundle,
  defaultExportDir,
  describeBundle,
  writeBundle,
} from './export.js';
import { buildStats } from './stats.js';
import { matchesAuditFilters, readAudit, readMcpAudit } from './audit/query.js';
import { buildAuditExport } from './audit/export.js';
import { knownHarnessIds as machineHarnessIds, launchWorkflow, previewWorkflowRun } from './workflows/launch.js';
import { normalizeTemplate } from './workflows/schema.js';
import { triggerSummary, validateTrigger } from './triggers/schema.js';
import { MAX_EVENTS, publicEvent, publicRun } from './store.js';
import { isTerminal } from './status.js';
import { safeEqual } from './util.js';
import { APP_ROOT, APP_VERSION } from './appinfo.js';
import { applyUpdate, checkForUpdate } from './update.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MAX_BODY = 256 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_RUNS = 20;

/** 只认这几张静态资源，路径完全由服务端决定，不接受任何用户输入拼接。 */
export const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/i18n.js', ['i18n.js', 'text/javascript; charset=utf-8']],
  ['/theme.js', ['theme.js', 'text/javascript; charset=utf-8']],
  // B06 把进度计算拆成了独立模块，app.js 里有 `import ... from './progress.js'`，
  // 但这里漏登记：浏览器拿到 404 后整个 app.js 都不会执行，界面永远停在
  // 「正在连接本地服务」。白名单式静态路由的代价，就是每加一个模块都得记两处。
  ['/progress.js', ['progress.js', 'text/javascript; charset=utf-8']],
  // A-404：编辑器拆成「纯模型 + DOM」两个模块，同样要登记。
  ['/workflows.js', ['workflows.js', 'text/javascript; charset=utf-8']],
  // A-405：触发器视图与编辑器一样是独立模块。
  ['/triggers.js', ['triggers.js', 'text/javascript; charset=utf-8']],
  ['/workflow-model.js', ['workflow-model.js', 'text/javascript; charset=utf-8']],
  ['/node-explain.js', ['node-explain.js', 'text/javascript; charset=utf-8']],
  ['/examples.js', ['examples.js', 'text/javascript; charset=utf-8']],
  // C03–C05：视图与交互继续拆模块，静态表必须同步；漏一个整页就不执行。
  ['/run-views.js', ['run-views.js', 'text/javascript; charset=utf-8']],
  ['/trigger-draft.js', ['trigger-draft.js', 'text/javascript; charset=utf-8']],
  ['/trigger-status.js', ['trigger-status.js', 'text/javascript; charset=utf-8']],
  ['/trigger-health.js', ['trigger-health.js', 'text/javascript; charset=utf-8']],
  ['/pointer-gesture.js', ['pointer-gesture.js', 'text/javascript; charset=utf-8']],
  ['/workflow-preview.js', ['workflow-preview.js', 'text/javascript; charset=utf-8']],
  // UI-04：错误诊断是独立模块。白名单漏一个，整个 app.js 都不会执行。
  ['/diagnostics.js', ['diagnostics.js', 'text/javascript; charset=utf-8']],
  // UI-01：未保存三选一被视图与编辑器共用，同样要登记。
  ['/unsaved.js', ['unsaved.js', 'text/javascript; charset=utf-8']],
  // UI-01：危险操作确认也共用同一个 dialog。
  ['/confirm.js', ['confirm.js', 'text/javascript; charset=utf-8']],
  // 全语言：服务端错误码的英文文案。
  ['/error-i18n.js', ['error-i18n.js', 'text/javascript; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml; charset=utf-8']],
]);

export function generateToken() {
  return randomBytes(24).toString('base64url');
}

/**
 * 沙箱能力的对外摘要（A-407）。
 *
 * 只暴露「能不能用、用的哪个、能覆盖哪些维度」，不暴露可执行文件路径
 * （那属于本机布局，界面不需要）。探测每次现算：装完 bwrap 不必重启服务。
 */
function sandboxSummary() {
  const probe = probeSandbox();
  return {
    available: Boolean(probe.best),
    mechanism: probe.best || '',
    levels: probe.levels,
    // bwrap 有命名空间，读是白名单；sandbox-exec 只 deny 写，读是 allow default。
    // 界面必须能区分「限制写入」与「限制读取」，否则会把它当成硬隔离。
    readScope: probe.readScope || '',
    note: probe.note,
  };
}

function sendJson(res, status, payload) {  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendEmpty(res, status) {
  res.writeHead(status, SECURITY_HEADERS);
  res.end();
}

/**
 * 产物层的错误自带 HTTP 语义（403/404/400），但 `ArtifactError` 不是
 * `HttpError`。不转换的话，一次「文件已不在」会变成 500「服务内部错误」，
 * 而真正的原因（被删了 / 不在授权范围）被吞掉。
 */
/**
 * 解析导出目录（P-307）。
 *
 * 默认落在数据目录下；用户指定目录时，必须位于已授权的工作区或数据目录内。
 * 「导出」是一次写盘动作，如果接受任意路径，它就成了比上传更宽松的写入口。
 *
 * `extraRoots` 非 null 时表示这次导出属于某个项目：除了全局根，它还必须在
 * 项目自己的文件范围内。空数组意味着项目范围已失效，直接拒绝——不能退回
 * 全局根。
 */
function resolveExportDir(core, requested, extraRoots = null) {
  const dataDir = path.dirname(core.store.file);
  if (extraRoots !== null && !extraRoots.length) {
    throw new HttpError(409, '项目的文件范围已失效，无法确定导出目录', 'project_roots_empty');
  }
  const roots = extraRoots === null
    ? [...core.config.settings.workspaceRoots, dataDir]
    : [...extraRoots, dataDir];
  // 用户没指定就用数据目录下的 exports；指定了就用他写的那个。
  // 两条路都可能指向一个**还不存在**的目录，而 authorizeCwd 只接受已存在的
  // 目录——直接调用会让「第一次导出」永远失败（默认目录本身就是这种情况）。
  const asked = requested == null ? '' : String(requested).trim();
  const target = asked || defaultExportDir(dataDir);
  // 相对路径会按服务端进程的 cwd 解析，等于让「导出到 reports」落在启动目录；
  // 这类含糊输入不该靠猜，直接让调用方写清楚。
  if (!path.isAbsolute(target)) {
    throw new HttpError(400, '导出目录必须是绝对路径', 'export_dir_relative');
  }
  return ensureDirWithin(target, roots);
}

/**
 * 把 `target` 变成「已存在、且真实路径在授权根内」的目录。
 *
 * 逐级创建而不是 `mkdir -r`：每一级都先 lstat，遇到符号链接就停下。
 * 递归创建会把中间某一级是指向外部的链接当成普通目录，等 realpath 发现
 * 越界时，目录已经在授权范围外被建出来了——写操作不能靠事后检查补救。
 *
 * 但「最深的已存在祖先」本身是链接时不该一律拒绝：数据目录被用户用
 * junction 挪到别的盘是很正常的做法，一律拒绝等于默认导出永远 403。
 * 这里解一次真实路径，交给 authorizeCwd 判断——它在根内就放行，在根外
 * 就 403，两种情况的结论都由真实路径决定，而不是由「是不是链接」决定。
 */
function ensureDirWithin(target, roots) {
  const absolute = path.resolve(String(target).trim());
  // 先找到最深的已存在祖先：它必须自己就在授权范围内。
  let ancestor = absolute;
  const pending = [];
  for (;;) {
    try {
      const info = lstatSync(ancestor);
      let real = ancestor;
      if (info.isSymbolicLink()) {
        try {
          real = realpathSync.native(ancestor);
        } catch {
          throw new HttpError(400, `导出目录无法解析：${ancestor}`, 'export_dir_unresolvable');
        }
      } else if (!info.isDirectory()) {
        throw new HttpError(400, '导出目录必须是一个文件夹', 'export_dir_not_dir');
      }
      if (!statSync(real).isDirectory()) {
        throw new HttpError(400, '导出目录必须是一个文件夹', 'export_dir_not_dir');
      }
      ancestor = real;
      break;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error?.code !== 'ENOENT') {
        throw new HttpError(400, `导出目录无法访问：${ancestor}`, 'export_dir_unreadable');
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        throw new HttpError(400, '导出目录路径无效', 'export_dir_invalid');
      }
      pending.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
  const realAncestor = authorizeCwd(ancestor, roots).real;
  let current = realAncestor;
  for (const part of pending) {
    const next = path.join(current, part);
    try {
      const info = lstatSync(next);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new HttpError(403, '导出目录不能是符号链接或文件', 'export_dir_symlink');
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error?.code !== 'ENOENT') {
        throw new HttpError(400, `导出目录无法创建：${next}`, 'export_dir_unwritable');
      }
      try {
        mkdirSync(next, { mode: 0o700 });
      } catch (mkdirError) {
        throw new HttpError(400, `导出目录无法创建：${next}`, 'export_dir_unwritable');
      }
    }
    current = next;
  }
  // 最后再走一次授权：创建过程中任何一级被换掉都会在这里暴露。
  return authorizeCwd(current, roots).real;
}

/**
 * 项目范围守卫（P-309）：运行、分支、续跑、重试都必须过这一关。
 *
 * 只校验 cwd 在全局根里是不够的——项目 P 的运行不能跑在项目 Q 的目录里，
 * 否则「项目」只是一个标签。
 */
function assertProjectScope(core, projectId, cwd) {
  if (!projectId) return;
  const project = core.projects.get(projectId);
  if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
  if (project.archivedAt) {
    throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
  }
  const roots = core.projects.rootsFor(project, core.config.settings.workspaceRoots);
  if (!roots.length) {
    throw new HttpError(409, '项目的文件范围已失效，请编辑项目后重试', 'project_roots_empty');
  }
  if (cwd) authorizeCwd(cwd, roots);
}

function sendExport(res, { path: file, bytes }, manifest) {
  sendJson(res, 201, {
    path: file,
    bytes,
    summary: describeBundle(manifest),
    manifest,
  });
}

function asHttpError(error) {
  if (error?.name === 'ArtifactError') {
    return new HttpError(error.status || 400, error.message, error.code || 'artifact_error');
  }
  return error;
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, '请求体过大', 'body_too_large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON', 'bad_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, '请求体必须是一个对象', 'bad_body');
  }
  return parsed;
}

function publicHarness(harness) {
  const auth = harness.auth || null;
  return {
    id: harness.id,
    name: harness.name,
    monogram: harness.monogram,
    detected: harness.detected,
    probeOk: harness.probeOk !== false,
    // 凭据冲突的一句话说明（多条引用指向不同密钥）。空串表示没有冲突。
    authDetail: harness.authDetail || '',
    authUsesStore: Boolean(harness.authUsesStore),
    baseUrlVia: harness.baseUrlVia || '',
    bridgeSuggested: harness.bridgeSuggested !== false,
    bridgeMode: harness.bridgeMode || 'auto',
    bridgeReason: harness.bridgeReason || '',
    bridgeAuto: harness.bridgeAuto === true,
    version: harness.version,
    enabled: harness.enabled,
    note: harness.note,
    experimental: Boolean(harness.experimental),
    custom: Boolean(harness.custom),
    model: harness.model || '',
    // 配的模型名会不会真被用上。为 false 时前端禁用输入框、状态行改写
    // 「由 Harness 自己决定」；这种 Harness 的 model 已在 listHarnesses 里清空。
    modelApplies: harness.modelApplies !== false,
    // 模型名靠一份 --patch overlay 落地（dsh）。界面据此解释「改了会写到哪里」，
    // 而不是含糊地说「保存后生效」。
    modelViaPatch: Boolean(harness.modelPatch),
    // 自定义接口地址：baseUrlEnv 为空表示这个 CLI 没有可用的地址开关，
    // 界面据此决定要不要显示输入框，避免给出一个填了也不生效的框。
    baseUrl: harness.baseUrl || '',
    baseUrlEnv: harness.baseUrlEnv || '',
    modelEnv: harness.modelEnv || '',
    // 协议转译：applies 决定有没有这个开关，bridge 是当前开着没有。
    // 端点地址（带一次性令牌）不往外发，界面只需要知道走没走转译。
    bridgeApplies: Boolean(harness.bridgeApplies),
    bridge: Boolean(harness.bridge),
    promptTransport: harness.promptTransport === 'stdin' ? 'stdin' : 'argv',
    // 旧字段保留给还没更新的调用方；新代码只看 promptTransport。
    promptMode: harness.promptTransport === 'stdin' ? 'stdin' : 'arg',
    // 这个 Harness 被授权透传的环境变量名与黑名单。只有名字，没有值。
    envPassthrough: Array.isArray(harness.envPassthrough) ? harness.envPassthrough : [],
    envBlocked: Array.isArray(harness.envBlocked) ? harness.envBlocked : [],
    timeoutMs: harness.timeoutMs,
    command: harness.command,
    // 详情页要显示真正会被执行的那条路径，而不是预设里的短名字。
    resolvedCommand: harness.resolvedCommand || '',
    // 走安装目录定位的预设（WorkBuddy / DSH）另有入口脚本，比运行时路径更能说明问题。
    resolvedEntry: harness.resolvedEntry || '',
    args: Array.isArray(harness.args) ? harness.args : [],
    // 详情页编辑的是模板：args 已经被 {root}/{entry} 填成了真实路径，
    // 绝对路径里有空格，在表单里往返一次就会被空格拆散，所以另给一份原件。
    commandTemplate: harness.commandTemplate || harness.command || '',
    argTemplate: Array.isArray(harness.argTemplate)
      ? harness.argTemplate
      : (Array.isArray(harness.args) ? harness.args : []),
    launchOverridden: Boolean(harness.launchOverridden),
    // 下面几项只用于界面呈现，不参与任何执行决策。
    authStatus: harness.authStatus || 'none',
    authMode: auth?.mode || 'none',
    authHint: auth?.hint || '',
    needsKey: auth?.mode === 'env' ? (auth.envKeys || []) : [],
    // 只有账号登录型、且本机确实找到了可执行文件，才给「打开登录终端」。
    loginAvailable: auth?.mode === 'login' && Boolean(harness.resolvedCommand),
    installRoot: harness.resolvedRoot || '',
    missingHint: harness.missingHint || '',
    // 能力自检的统计。只给数字，完整画像走 /api/harnesses/:id/capabilities——
    // 详情页一次只看一个 Harness，没理由让每次状态轮询都背着十份画像。
    capabilitySummary: harness.capabilitySummary || null,
  };
}

/* ── 登录终端 ───────────────────────────────────────────── */

/**
 * cmd.exe 只有一层可用的引号：整段包双引号。
 * 双引号本身没法可靠转义（`""` 在 cmd 里的行为取决于后续解析），遇到就直接拒绝，
 * 不去猜。`%` 在引号内仍会展开变量，所以在批处理里要写成 `%%`。
 */
function cmdQuote(value) {
  const text = String(value);
  if (/["\r\n\0]/.test(text)) {
    throw new HttpError(400, '命令里含有无法安全转义的字符', 'unsafe_login_cmd');
  }
  if (!/[\s&|<>^()%!]/.test(text)) return text;
  return `"${text.replace(/%/g, '%%')}"`;
}

/** POSIX：单引号包住，内部单引号用 '\'' 断开再拼接。 */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** 起一个和本进程脱钩的子进程，并等到它真的被创建出来。 */
function spawnDetached(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', ...options });
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
    child.once('error', reject);
  });
}

/**
 * 生成登录脚本。
 *
 * 抽成纯函数是为了能直接检查引号结果——真跑一次会弹出终端窗口，
 * 不适合放进自动化验证里。
 */
export function buildLoginScript(spec, cwd, platform = process.platform) {
  if (platform === 'win32') {
    const lines = ['@echo off', 'chcp 65001 >nul'];
    if (spec.runAsNode) lines.push('set "ELECTRON_RUN_AS_NODE=1"');
    for (const [key, value] of Object.entries(spec.env || {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      const text = String(value).replace(/["\r\n]/g, '').replace(/%/g, '%%');
      lines.push(`set "${key}=${text}"`);
    }
    lines.push(`cd /d ${cmdQuote(cwd)}`);
    lines.push([spec.command, ...spec.args].map(cmdQuote).join(' '));
    lines.push('echo.');
    lines.push('echo 完成登录后可以直接关闭这个窗口，回到 icolink 点「重新检测」。');
    return { kind: 'cmd', text: `${lines.join('\r\n')}\r\n` };
  }
  // POSIX：命令行走单引号，别拿 Windows 的规则套上去。
  // 环境变量用 `VAR=值 命令` 的前缀形式，和 Windows 那份 set 一一对应；
  // 打包后的 mac/linux 版本同样靠 ELECTRON_RUN_AS_NODE 才能跑 js 入口。
  const env = { ...(spec.env || {}) };
  if (spec.runAsNode) env.ELECTRON_RUN_AS_NODE = '1';
  const prefix = Object.entries(env)
    .filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && value != null)
    .map(([key, value]) => `${key}=${shellQuote(value)}`)
    .join(' ');
  const line = [spec.command, ...spec.args].map(shellQuote).join(' ');
  return { kind: 'sh', text: `cd ${shellQuote(cwd)} && ${prefix ? `${prefix} ` : ''}${line}` };
}

/**
 * 在真实终端里打开 CLI 的登录流程。
 *
 * 为什么必须开窗口：OAuth 与设备码都要把授权链接交给浏览器、再等回调，
 * 服务端后台进程既看不到提示也接不住交互。写一个临时脚本再 `start` 它，
 * 可以避开 cmd 那一层引号嵌套（命令里有中文路径和空格）。
 */
async function openLoginTerminal(harness, cwd) {
  const spec = loginSpec(harness);
  if (!spec) throw new HttpError(400, '这个 Harness 不需要账号登录', 'no_login');

  if (process.platform === 'win32') {
    const script = buildLoginScript(spec, cwd, 'win32');
    // 文件名带随机后缀：避免同一秒内连点两次时两次写入同一个脚本。
    const scriptPath = path.join(os.tmpdir(), `icolink-login-${randomBytes(6).toString('hex')}.cmd`);
    // 登录脚本进的是系统临时目录，同机其他用户可能读得到。
    // 现在内容不含密钥，但 preset 的 env 一旦带上敏感值就会变成落盘点，
    // 所以从一开始就按 0600 写。
    await writeFile(scriptPath, script.text, { encoding: 'utf8', mode: 0o600 });

    // 不要加 /s：它会让 cmd 按「整行只剩一层引号」的规则重新切词，
    // 而这里的 start "title" 本身就要靠引号分区，加了反而容易解析错。
    await spawnDetached(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/c', `start "icolink Login" cmd.exe /k "${scriptPath}"`],
      { windowsHide: false, windowsVerbatimArguments: true },
    );
    return;
  }

  const script = buildLoginScript(spec, cwd).text;

  // macOS：交给 Terminal.app，脚本里先切目录再跑，登录完窗口留着看结果。
  if (process.platform === 'darwin') {
    await spawnDetached('osascript', [
      '-e', `tell application "Terminal" to do script ${JSON.stringify(script)}`,
      '-e', 'tell application "Terminal" to activate',
    ]);
    return;
  }

  // Linux：没有统一入口，按常见终端依次尝试。
  const candidates = [
    ['x-terminal-emulator', ['-e', 'bash', '-lc', `${script}; exec bash`]],
    ['gnome-terminal', ['--', 'bash', '-lc', `${script}; exec bash`]],
    ['konsole', ['-e', 'bash', '-lc', `${script}; exec bash`]],
    ['xterm', ['-e', 'bash', '-lc', `${script}; exec bash`]],
  ];
  for (const [command, args] of candidates) {
    try {
      await spawnDetached(command, args);
      return;
    } catch {
      /* 换下一个终端 */
    }
  }
  throw new HttpError(501, '没有找到可用的终端程序，请在手动终端里运行登录命令', 'no_terminal');
}

/**
 * 只读列一层目录（共享表单的「选择文件/目录」用）。
 *
 * 纯 Web 没有原生文件选择器，能做的是把「项目工作目录里有什么」如实列出来：
 * - 只读，不返回文件内容，也不接受写操作；
 * - 路径必须落在项目自己的根目录里（authorizeCwd 解析真实路径后再判）；
 * - 链接一律跳过：链接可能指到根外，展开展示等于把边界交给攻击者；
 * - `.icolink` 是内部目录（上传、会话），不列出来，避免被误共享；
 * - 一次最多 400 条，超出明确告诉调用方「还有更多」。
 */
function browseProjectFiles(core, projectId, askedPath = '') {
  const project = core.projects.get(projectId);
  if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
  const roots = core.projects.rootsFor(project, core.config.settings.workspaceRoots);
  if (!roots.length) throw new HttpError(409, '这个项目没有可用的工作目录', 'roots_empty');
  const base = authorizeCwd(project.cwd || roots[0], roots).real;
  const asked = String(askedPath || '');
  if (!asked) {
    // 空 = 项目根。
  } else if (path.isAbsolute(asked)) {
    throw new HttpError(400, '浏览路径必须是相对路径', 'browse_path_invalid');
  }
  const target = asked ? path.resolve(base, asked) : base;
  let real;
  try {
    real = authorizeCwd(target, roots).real;
  } catch {
    // 越界与「不存在 / 不是目录」分开报，但不借报错泄露根外是否存在：
    // 只有字面路径就在项目根内时才继续判断，其余一律按越界处理。
    const lexical = path.resolve(target);
    const inside = lexical === base || lexical.startsWith(`${base}${path.sep}`);
    if (!inside) throw new HttpError(403, '这个路径不在项目的工作目录里', 'browse_forbidden');
    let probe = null;
    try {
      probe = statSync(lexical);
    } catch {
      // 不存在就是不存在。
    }
    if (probe && !probe.isDirectory()) {
      throw new HttpError(400, '只能浏览目录', 'browse_not_dir');
    }
    throw new HttpError(404, '这个目录不存在', 'browse_missing');
  }
  let info;
  try {
    info = statSync(real);
  } catch {
    throw new HttpError(404, '这个目录不存在', 'browse_missing');
  }
  if (!info.isDirectory()) throw new HttpError(400, '只能浏览目录', 'browse_not_dir');

  const toRelative = (absolute) => path.relative(base, absolute).split(path.sep).join('/');
  const entries = [];
  let truncated = false;
  // opendir + readSync 而不是 readdirSync：目录里可能有几十万项，
  // 一次读进数组会把主线程卡住；这里只需要前 400 条。
  let directory;
  try {
    directory = opendirSync(real);
  } catch {
    throw new HttpError(403, '这个目录不可读', 'browse_unreadable');
  }
  try {
    for (;;) {
      let item = null;
      try {
        item = directory.readSync();
      } catch {
        break;
      }
      if (!item) break;
      if (entries.length >= 400) {
        truncated = true;
        break;
      }
      if (item.name === '.icolink') continue;
      const full = path.join(real, item.name);
      let child;
      try {
        child = lstatSync(full);
      } catch {
        continue;
      }
      // 链接不展开：它可能指到工作区外，列出来就会被当成可共享路径。
      if (child.isSymbolicLink()) continue;
      if (!child.isDirectory() && !child.isFile()) continue;
      entries.push({
        name: item.name,
        path: toRelative(full),
        type: child.isDirectory() ? 'dir' : 'file',
        size: child.isFile() ? Number(child.size) || 0 : 0,
      });
    }
  } finally {
    try {
      directory.closeSync();
    } catch {
      // 已经关掉了。
    }
  }
  entries.sort((a, b) => (
    a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)
  ));

  // 上一级：到项目根就停，不允许借「上一级」走出授权范围。
  let parent = null;
  if (toRelative(real) !== '') {
    const up = path.dirname(real);
    try {
      authorizeCwd(up, roots);
      parent = toRelative(up);
    } catch {
      parent = null;
    }
  }
  return {
    path: toRelative(real),
    parent,
    entries,
    truncated,
  };
}

/**
 * 启动本地服务。
 * 绑定 127.0.0.1，端口默认由系统分配；令牌只在主进程内交给窗口，
 * 通过 URL fragment 传递，既不打印也不落盘。
 */
export async function startServer({ core, token, port = 0, host = '127.0.0.1', runtime = null }) {
  let boundPort = port;
  const rateBuckets = new Map();
  // 导出是唯一会把「整份产物」读进内存的动作。同时跑两个就是在赌内存；
  // 这里单飞，第二个请求拿到 429，等第一个结束再来。
  let exportInFlight = false;
  let detectInflight = null;
  let updateCheckAt = 0;
  let updateChecked = null;
  let updateApplying = false;

  /**
   * 更新能力由外壳注入：打包运行时知道 resources/app 在哪、怎么重启；
   * 纯 Node / 开发目录则只能走 git。这里的默认值保证即使没人注入，
   * 「检查更新」仍然可用，只是「应用更新」会明确报不支持。
   */
  const appRuntime = {
    packaged: runtime?.packaged === true,
    appRoot: runtime?.appRoot || APP_ROOT,
    appDir: runtime?.appDir || '',
    restart: typeof runtime?.restart === 'function' ? runtime.restart : null,
    // 必须是显式的 true：没人注入 runtime（纯 Node、测试）时既没有重启能力，
    // 也不知道 appDir 在哪，此时「应用更新」应当立刻报不支持，而不是跑完
    // git pull 才让「restart 是空的」这件事在用户面前暴露。
    canUpdate: runtime?.canUpdate === true,
  };

  const server = http.createServer((req, res) => {
    const startedAt = Date.now();
    handle(req, res).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : '服务内部错误';
      if (!(error instanceof HttpError)) {
        console.error('[icolink] 未处理异常：', error?.message || error);
      }
      if (!res.headersSent && !res.destroyed) {
        // 只有 HttpError 的 code 是给用户看的；其余异常的 code 是 Node 的
        // 系统错误码（ENOENT/EACCES…），回给前端等于免费提供本机环境情报。
        const code = error instanceof HttpError ? error.code : 'internal';
        sendJson(res, status, { error: message, code });
      } else if (!res.writableEnded && !res.destroyed) {
        // 上传超时 / 客户端断开之后连接已经没了：再 end 一次只会抛
        // ERR_STREAM_WRITE_AFTER_END，把真正的原因盖掉。
        res.end();
      }
    }).finally(() => {
      const target = String(req.url || '/').split('?')[0];
      console.log(`[icolink] ${req.method} ${target} ${res.statusCode} ${Date.now() - startedAt}ms`);
    });
  });

  // Node 默认 requestTimeout 是 5 分钟。上传 64 MB 或某个接口短暂卡顿都可能
  // 撞上这条默认值；真正的上限由各接口自己的体积/超时控制负责。
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.timeout = 0;

  function checkRate(req) {
    const key = req.socket.remoteAddress || 'local';
    const now = Date.now();
    const bucket = (rateBuckets.get(key) || []).filter((time) => now - time < RATE_WINDOW_MS);
    if (bucket.length >= RATE_MAX_RUNS) {
      throw new HttpError(429, '请求过于频繁，请稍后再试', 'rate_limited');
    }
    bucket.push(now);
    rateBuckets.set(key, bucket);
  }

  /** 导出单飞：同一时刻只允许一个导出，避免两个包同时把内存打满。 */
  async function withExportLock(task) {
    if (exportInFlight) {
      throw new HttpError(429, '已有导出正在进行，请等它完成后再试', 'export_busy');
    }
    exportInFlight = true;
    try {
      return await task();
    } finally {
      exportInFlight = false;
    }
  }

  function requireToken(req) {
    const header = String(req.headers.authorization || '');
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const provided = match ? match[1].trim() : String(req.headers['x-icolink-token'] || req.headers['x-conductor-token'] || '').trim();
    if (!provided || !safeEqual(provided, token)) {
      throw new HttpError(401, '缺少或无效的启动令牌', 'unauthorized');
    }
  }

  async function handle(req, res) {
    if (!hostAllowed(req.headers.host, boundPort)) {
      throw new HttpError(403, '拒绝非本机 Host 的请求', 'bad_host');
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    // 静态资源不需要令牌：页面本身不含任何数据，拿到令牌前它只会显示连接提示。
    if (method === 'GET' && STATIC_FILES.has(pathname)) {
      const [file, type] = STATIC_FILES.get(pathname);
      const body = await readFile(path.join(PUBLIC_DIR, file));
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': type,
        'Content-Length': body.length,
      });
      res.end(body);
      return;
    }

    if (!pathname.startsWith('/api/')) {
      throw new HttpError(404, '找不到该地址', 'not_found');
    }

    requireToken(req);

    // health 也要令牌：否则本机任意进程都能靠它探出「icolink 正在这个端口上跑」，
    // 为后续猜测和打击面筛选提供免费信号。它没有任何需要匿名可达的理由。
    if (pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD' && !originAllowed(req.headers.origin, boundPort)) {
      throw new HttpError(403, '拒绝跨站请求', 'bad_origin');
    }

    if (pathname === '/api/state' && method === 'GET') {
      const settings = core.config.settings;
      sendJson(res, 200, {
        harnesses: (await core.config.listHarnessesAsync()).map(publicHarness),
        settings,
        secrets: core.config.secretsSummary(),
        modes: MODES,
        // 项目列表（P-309）。归档的也一起给：管理界面要能取消归档，
        // 而历史筛选由前端按 projectId 决定。
        projects: core.projects ? core.projects.list({ includeArchived: true }) : [],
        // 高权限变量清单由 runner 唯一维护，界面拿这份去标红，不各自抄一份。
        highPrivilegeEnv: [...HIGH_PRIVILEGE_ENV],
        runs: core.store.list(40),
        defaults: {
          cwd: settings.workspaceRoots[0],
          // 导出默认落点（P-307）：界面把它显示出来，用户不必去猜文件在哪。
          exportDir: defaultExportDir(path.dirname(core.store.file)),
        },
        // 转译层是不是真的在听。它起不来时界面要能看出来，
        // 否则用户只会看到「开关开着，CLI 还是走原来的地址」。
        bridge: { running: Boolean(core.bridge?.running) },
        // 网络行为台账（P-312）：设置页直接渲染这一份，不再由前端另抄一遍。
        // 台账在 src/network.js，test/network.test.js 会核对它和真实 fetch 调用点
        // 是否对得上——这条接口是把「文档」和「界面」绑在同一份数据上的那根线。
        network: { behavior: NETWORK_BEHAVIOR },
        // 系统级沙箱的能力（A-407）：只报「本机有什么」，不报「已启用」。
        // 界面据此决定要不要显示「沙箱」这一档，以及为什么不可用。
        sandbox: sandboxSummary(),
        // 审计健康（A-410）：写失败是「看起来记了、其实没记」的最坏形态，
        // 界面要能读到 writable/lastError，而不是只显示「还没有记录」。
        // status() 每次都会 readdir + 逐文件 stat，只算一次。
        audit: (() => {
          const status = core.audit?.status?.() || {};
          return {
            writable: status.writable !== false,
            lastError: status.lastError || '',
          };
        })(),
        // 版本号的唯一来源是 package.json；界面在设置页展示它，
        // 更新检查也用它当基线。packaged 决定「应用更新」走哪条路径。
        app: {
          version: APP_VERSION,
          packaged: appRuntime.packaged,
          updateEnabled: appRuntime.canUpdate,
        },
      });
      return;
    }

    /* ── 项目（P-309） ─────────────────────────────────── */

    // MCP 客户端权限（A-402 / C02）：此前只有 CLI，界面无法查看「这个客户端
    // 到底能做什么」。权限变更必须进审计——HTTP 不能成为绕过那条规则的旁路。
    const mcpClientMatch = /^\/api\/mcp-clients(?:\/([a-z0-9_-]{1,40}))?$/.exec(pathname);
    if (mcpClientMatch) {
      const clientId = mcpClientMatch[1] || '';
      if (method === 'GET' && !clientId) {
        sendJson(res, 200, {
          // default 是内置身份，不可改；单独返回，界面才能把它标成「兼容旧版」。
          default: defaultMcpClient(),
          clients: core.config.mcpClients || [],
        });
        return;
      }
      if (method === 'POST' && !clientId) {
        const body = await readJsonBody(req);
        const result = core.config.upsertMcpClient(body);
        const scopeSize = (value) => {
          if (value === '*') return 'all';
          return String(Array.isArray(value) ? value.length : 0);
        };
        core.audit?.append({
          type: 'perm',
          event: 'perm.change',
          reason: result.created ? 'mcp.client.create' : 'mcp.client.update',
          detail: {
            client: result.client.id,
            harnesses: scopeSize(result.client.allow?.harnesses),
            projects: scopeSize(result.client.allow?.projects),
            actions: Object.entries(result.client.actions || {})
              .filter(([, on]) => on === true)
              .map(([name]) => name)
              .join(','),
            confirm: result.client.requireConfirm === true,
          },
        });
        sendJson(res, result.created ? 201 : 200, {
          client: result.client,
          created: result.created,
        });
        return;
      }
      if (method === 'DELETE' && clientId) {
        const result = core.config.removeMcpClient(clientId);
        core.audit?.append({
          type: 'perm',
          event: 'perm.change',
          reason: 'mcp.client.remove',
          detail: {
            client: result.before.id,
            actions: Object.entries(result.before.actions || {})
              .filter(([, on]) => on === true)
              .map(([name]) => name)
              .join(','),
          },
        });
        sendJson(res, 200, { removed: true });
        return;
      }
      throw new HttpError(405, '不支持的方法', 'method_not_allowed');
    }

    if (pathname === '/api/projects' && method === 'GET') {
      sendJson(res, 200, { projects: core.projects.list({ includeArchived: true }) });
      return;
    }

    if (pathname === '/api/projects' && method === 'POST') {
      const body = await readJsonBody(req);
      const result = core.projects.create(body, {
        globalRoots: core.config.settings.workspaceRoots,
      });
      if (!result.ok) throw new HttpError(400, result.error, result.code);
      sendJson(res, 201, { project: result.project });
      return;
    }

    /* ── 跨项目共享（A-409） ───────────────────────────── */

    if ((pathname.startsWith('/api/shares/') || /^\/api\/projects\/[^/]+\/shares(?:\/preview)?$/.test(pathname)) && !core.projectShares) {
      throw new HttpError(409, '跨项目共享没有初始化', 'share_unavailable');
    }

    const shareMatch = /^\/api\/shares\/(shr_[a-z0-9]{8,20})$/.exec(pathname);
    if (shareMatch) {
      const shareId = shareMatch[1];
      if (method !== 'DELETE') throw new HttpError(405, '只支持删除共享授权', 'method_not_allowed');
      const result = core.projectShares?.revoke(shareId);
      if (!result?.ok) throw new HttpError(404, '找不到这个共享授权', 'share_missing');
      // 权限撤销要立刻生效：正在使用这条授权的运行一并取消，而不是等它跑完。
      const canceled = [];
      const cancelFailed = [];
      for (const item of core.store.list(500)) {
        const run = core.store.get(item.id);
        if (!run || isTerminal(run.state)) continue;
        if (!(Array.isArray(run.crossProject) ? run.crossProject : []).some((entry) => entry.shareId === shareId)) continue;
        try {
          core.orchestrator.cancel(run.id);
          canceled.push(run.id);
        } catch (error) {
          // 别的进程持有的运行取消不了：这是「没有停」而不是「已停」，
          // 不能悄悄从 canceledRuns 里消失。
          cancelFailed.push({ runId: run.id, reason: error?.message || '取消失败' });
        }
      }
      sendJson(res, 200, {
        revoked: true, share: result.share, canceledRuns: canceled, cancelFailed,
      });
      // 撤销是权限变更里最该留痕的一种：它把「谁能读谁的数据」改回去了。
      // 只记项目与路径条数，不记路径原文——审计要能长期保留。
      core.audit?.append({
        type: 'perm',
        event: 'perm.change',
        reason: 'share.revoke',
        detail: {
          shareId,
          from: result.share.fromProjectId,
          to: result.share.toProjectId,
          paths: Array.isArray(result.share.paths) ? result.share.paths.length : 0,
          canceled: canceled.length,
        },
      });
      return;
    }

    // 共享表单的只读目录浏览（U04 尾项）：纯 Web 没有原生选择器，
    // 只把「项目工作目录里有什么」列出来。与共享创建共用项目根校验：
    // 浏览不到的地方，也共享不出去。
    const projectBrowseMatch = /^\/api\/projects\/(prj_[a-z0-9]{8,20})\/browse$/.exec(pathname);
    if (projectBrowseMatch) {
      if (method !== 'GET') throw new HttpError(405, '只支持 GET 浏览', 'method_not_allowed');
      sendJson(res, 200, browseProjectFiles(
        core,
        projectBrowseMatch[1],
        url.searchParams.get('path') || '',
      ));
      return;
    }

    // 共享创建前的预检（U03）：不落盘，返回规范路径、类型与目录里的疑似
    // 凭据文件。与 create 共用同一套校验，预检报的错就是创建会报的错。
    const projectSharePreviewMatch = /^\/api\/projects\/(prj_[a-z0-9]{8,20})\/shares\/preview$/.exec(pathname);
    if (projectSharePreviewMatch) {
      if (method !== 'POST') throw new HttpError(405, '只支持 POST 预检', 'method_not_allowed');
      const fromProjectId = projectSharePreviewMatch[1];
      const project = core.projects.get(fromProjectId);
      if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
      const body = await readJsonBody(req);
      sendJson(res, 200, core.projectShares.preview({
        fromProjectId,
        toProjectId: body.toProjectId,
        paths: body.paths,
      }));
      return;
    }

    const projectShareMatch = /^\/api\/projects\/(prj_[a-z0-9]{8,20})\/shares$/.exec(pathname);
    if (projectShareMatch) {
      const fromProjectId = projectShareMatch[1];
      const project = core.projects.get(fromProjectId);
      if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
      if (method === 'GET') {
        sendJson(res, 200, {
          outgoing: core.projectShares.list({ fromProjectId }),
          incoming: core.projectShares.list({ toProjectId: fromProjectId }),
        });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const share = core.projectShares.create({
          fromProjectId,
          toProjectId: body.toProjectId,
          paths: body.paths,
          note: body.note,
          // 目录里有疑似凭据时必须显式确认；界面上的勾选框就是这一位。
          allowSensitive: body.allowSensitive === true,
        });
        // 建授权同样是权限变更：谁把哪个项目的数据授权给了谁、几条路径。
        // 不记路径原文与备注——备注是自由文本，可能带客户名。
        core.audit?.append({
          type: 'perm',
          event: 'perm.change',
          reason: 'share.create',
          detail: {
            shareId: share.id,
            from: share.fromProjectId,
            to: share.toProjectId,
            paths: share.paths.length,
          },
        });
        sendJson(res, 201, { share });
        return;
      }
      throw new HttpError(405, '不支持的方法', 'method_not_allowed');
    }

    const projectMatch = /^\/api\/projects\/(prj_[a-z0-9]{8,20})(\/archive|\/runs|\/tasks|\/export)?$/.exec(pathname);
    if (projectMatch) {
      const projectId = projectMatch[1];
      const action = projectMatch[2] || '';
      const project = core.projects.get(projectId);
      if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');

      if (!action && method === 'GET') {
        sendJson(res, 200, { project });
        return;
      }

      if (!action && method === 'PATCH') {
        const body = await readJsonBody(req);
        const result = core.projects.update(projectId, body, {
          globalRoots: core.config.settings.workspaceRoots,
        });
        if (!result.ok) throw new HttpError(400, result.error, result.code);
        sendJson(res, 200, { project: result.project });
        return;
      }

      if (action === '/archive' && method === 'POST') {
        const body = await readJsonBody(req);
        // 只认显式的 false：没有 body 时按「归档」处理，与按钮语义一致。
        const updated = core.projects.archive(projectId, body.archived !== false);
        sendJson(res, 200, { project: updated });
        return;
      }

      if (action === '/runs' && method === 'GET') {
        // 历史仍以运行索引为准：项目只负责筛选，不另存一份。
        sendJson(res, 200, {
          runs: core.store.list(40).filter((run) => run.projectId === projectId),
        });
        return;
      }

      if (action === '/tasks' && method === 'GET') {
        const rows = [];
        for (const entry of core.store.list(40)) {
          if (entry.projectId !== projectId) continue;
          const run = core.store.get(entry.id);
          if (!run?.graph?.tasks) continue;
          for (const task of run.graph.tasks) {
            rows.push({
              runId: run.id,
              runTitle: entry.title || '',
              taskId: task.id,
              title: task.title || task.id,
              status: task.status || '',
              harnessId: task.assignedHarness || '',
              attempts: Number(task.attempts) || 0,
              artifacts: Array.isArray(task.artifacts) ? task.artifacts.slice(0, 8) : [],
              updatedAt: run.updatedAt || run.createdAt,
            });
          }
        }
        rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
        sendJson(res, 200, { tasks: rows });
        return;
      }

      if (action === '/export' && method === 'POST') {
        const body = await readJsonBody(req);
        if (Array.isArray(body.include) && body.include.length === 0) {
          throw new HttpError(400, '至少选择要导出的内容', 'export_include_empty');
        }
        const runs = core.store.list(40)
          .filter((run) => run.projectId === projectId)
          .map((run) => core.store.get(run.id))
          .filter(Boolean);
        if (!runs.length) {
          throw new HttpError(400, '这个项目还没有运行记录，无法导出', 'project_empty');
        }
        await withExportLock(async () => {
          // 先登记产出：导出要带附件，而附件元数据是按需索引的。
          for (const run of runs) {
            try {
              await core.artifacts.indexRun(run);
            } catch {
              /* 单个运行的登记失败不阻断整包导出 */
            }
          }
          const bundle = await buildProjectBundle({
            project,
            runs,
            manager: core.artifacts,
            knowledgeOf: (runId) => core.orchestrator.knowledgeOf(runId)?.entries || [],
            include: body.include,
          });
          const roots = core.projects.rootsFor(project, core.config.settings.workspaceRoots);
          const dir = resolveExportDir(core, typeof body.dir === 'string' ? body.dir : '', roots);
          const written = await writeBundle({
            entries: bundle.entries,
            dir,
            baseName: `icolink-${project.id}`,
          });
          sendExport(res, written, bundle.manifest);
        });
        return;
      }
    }

    // ── 自动触发器（A-405）──────────────────────────────────
    const triggerWorkflow = (id) => core.workflows?.get?.(id) || null;
    // 响应只回摘要：口令是只写字段，创建/更新后也不该把明文再发回客户端。
    const publicTrigger = (item) => triggerSummary(item, triggerWorkflow(item.workflowId)?.name || '');
    // 不能引用下面工作流区块里的同名局部函数：那个 `const` 在本分支返回前还没初始化（TDZ）。
    const triggerHarnessIds = () => machineHarnessIds(core);
    const validateForStore = (trigger, { workflow, harnessIds }) => validateTrigger(trigger, {
      workflow, harnessIds,
    });

    if (pathname === '/api/triggers' && method === 'GET') {
      const items = core.triggers.list((workflowId) => triggerWorkflow(workflowId)?.name || '');
      // armed 与实际状态分开报：禁用的、模板被删的、执行者被卸的都还在列表里，
      // 但用户要能一眼看出「它现在其实跑不起来」。
      const details = items.map((item) => {
        const full = core.triggers.get(item.id);
        return { ...item, status: core.triggerManager.statusOf(full) };
      });
      sendJson(res, 200, { triggers: details, running: core.triggerManager.running });
      return;
    }

    if (pathname === '/api/triggers' && method === 'POST') {
      const body = await readJsonBody(req);
      const result = core.triggers.create(body, {
        workflow: triggerWorkflow(body?.workflowId),
        harnessIds: triggerHarnessIds(),
        validate: validateForStore,
      });
      if (!result.ok) throw new HttpError(400, result.error, result.code);
      core.triggerManager.refresh();
      sendJson(res, 201, { trigger: publicTrigger(result.trigger) });
      return;
    }

    const triggerMatch = /^\/api\/triggers\/(trg_[a-z0-9]{8,16})(\/fire|\/cancel|\/test)?$/.exec(pathname);
    if (triggerMatch) {
      const triggerId = triggerMatch[1];
      const action = triggerMatch[2] || '';
      const trigger = core.triggers.get(triggerId);
      if (!trigger) throw new HttpError(404, '找不到这个触发器', 'trigger_missing');

      if (!action && method === 'GET') {
        sendJson(res, 200, { trigger: publicTrigger(trigger), status: core.triggerManager.statusOf(trigger) });
        return;
      }

      if (!action && method === 'PATCH') {
        const body = await readJsonBody(req);
        // 开关单独走一条：PATCH 里带 enabled 也认，但 setEnabled 不重校验模板，
        // 「模板暂时不可用」不该阻止用户先把触发器关掉。
        if (body && Object.keys(body).length === 1 && typeof body.enabled === 'boolean') {
          const result = core.triggers.setEnabled(triggerId, body.enabled);
          if (!result.ok) throw new HttpError(404, result.error, result.code);
          core.triggerManager.refresh();
          sendJson(res, 200, { trigger: publicTrigger(result.trigger) });
          return;
        }
        const workflowId = body?.workflowId !== undefined ? body.workflowId : trigger.workflowId;
        const result = core.triggers.update(triggerId, body, {
          workflow: triggerWorkflow(workflowId),
          harnessIds: triggerHarnessIds(),
          validate: validateForStore,
        });
        if (!result.ok) throw new HttpError(400, result.error, result.code);
        core.triggerManager.refresh();
        sendJson(res, 200, { trigger: publicTrigger(result.trigger) });
        return;
      }

      if (!action && method === 'DELETE') {
        const result = core.triggers.remove(triggerId);
        if (!result.ok) throw new HttpError(404, result.error, result.code);
        core.triggerManager.refresh();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (action === '/test' && method === 'POST') {
        // 测试触发：只校验（模板/执行者/项目/参数/目录/口令），不启动运行、
        // 不记触发、不占去重与限频窗口。返回检查清单 + 运行计划摘要。
        sendJson(res, 200, await core.triggerManager.test(triggerId));
        return;
      }

      if (action === '/fire' && method === 'POST') {
        const body = await readJsonBody(req);
        // 桌面端「立即触发」是内部人工操作，凭 Bearer 令牌授权；口令只保护
        // 外部 webhook 入口。以前不分调用方一律校验口令，导致设了口令的触发器
        // 在界面上永远点不动——界面拿不到、也不该拿到明文口令。
        const manual = body?.manual === true;
        if (!manual && trigger.type === 'webhook' && trigger.secret) {
          const provided = req.headers['x-icolink-trigger-secret'];
          if (!safeEqual(String(provided || ''), trigger.secret)) {
            throw new HttpError(401, '触发器口令不正确', 'trigger_secret_invalid');
          }
        }
        const eventId = typeof body?.eventId === 'string' ? body.eventId.trim().slice(0, 80) : '';
        const result = await core.triggerManager.fire(triggerId, {
          reason: typeof body?.reason === 'string' && body.reason.trim()
            ? body.reason.trim().slice(0, 120)
            : '手动触发',
          // 外部事件用它做幂等：同一个 eventId 在去抖窗口内只跑一次。
          eventKey: eventId ? `webhook:${triggerId}:${eventId}` : '',
          dedupeSec: 600,
          manual,
        });
        if (result.skipped) {
          // 限频/去重是「这次不跑」，回 200；权限、参数、模板、内部错误要按
          // 真实状态码回：外部调用方才能区分「稍后重试」和「重试无用」。
          if (Number(result.status) >= 400) {
            throw new HttpError(Number(result.status), result.reason, result.code || 'trigger_blocked');
          }
          if (result.code === 'trigger_blocked') {
            throw new HttpError(500, result.reason, 'trigger_blocked');
          }
          sendJson(res, 200, { skipped: true, reason: result.reason });
          return;
        }
        // 与其它运行接口一样只回公开形状：内部记录里有 design、permission
        // 这些不该由一次触发回给调用方的东西。
        sendJson(res, 201, { run: publicRun(result.run) });
        return;
      }

      if (action === '/cancel' && method === 'POST') {
        const result = core.triggerManager.cancelLast(triggerId);
        sendJson(res, 200, result);
        return;
      }

      throw new HttpError(405, '这个触发器不支持该操作', 'method_not_allowed');
    }

    // ── 崩溃恢复（A-406）──────────────────────────────────
    // 默认只读：给出「哪些运行被打断了、能不能自动续」。真正的恢复要显式
    // 调用 POST —— 一个巡检请求不该在后台悄悄启动一队 CLI。
    if (pathname === '/api/recovery' && method === 'GET') {
      sendJson(res, 200, {
        entries: core.recovery ? core.recovery.scan() : [],
        // 检查点写失败时恢复能力已经降级，但列表看起来一切正常：
        // 把这个信号带出来，界面/CLI 才有得解释。
        degraded: core.checkpoints?.degraded || '',
      });
      return;
    }

    const recoveryMatch = /^\/api\/recovery\/(run_[A-Za-z0-9_-]{4,40})$/.exec(pathname);
    if (recoveryMatch) {
      const runId = recoveryMatch[1];
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const result = await core.recovery.recover(runId, {
          force: body?.force === true,
          reason: typeof body?.reason === 'string' ? body.reason : '',
        });
        if (result.needsConfirmation) {
          // 409 而不是 400：请求本身合法，只是需要用户先确认「重跑可能重复写文件」。
          sendJson(res, 409, {
            error: result.error,
            code: 'recovery_needs_confirmation',
            plan: result.plan,
          });
          return;
        }
        if (result.nothing) {
          sendJson(res, 200, { nothing: true, reason: result.plan.reason });
          return;
        }
        sendJson(res, 201, { run: result.run, plan: result.plan });
        return;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, core.recovery.drop(runId));
        return;
      }
      throw new HttpError(405, '这个恢复接口不支持该操作', 'method_not_allowed');
    }

    // ── 工作流模板（A-403）──────────────────────────────────
    // 校验引用要用「这台机器真实有哪些 Harness」。mergeHarnesses 只合并配置，
    // 不探测版本，适合每次请求都算一次。
    const knownHarnessIds = () => core.config.mergeHarnesses().map(({ merged }) => merged.id);

    if (pathname === '/api/workflows' && method === 'GET') {
      sendJson(res, 200, { workflows: core.workflows.list() });
      return;
    }

    if (pathname === '/api/workflows' && method === 'POST') {
      const body = await readJsonBody(req);
      const result = core.workflows.create(body, { harnessIds: knownHarnessIds() });
      if (!result.ok) throw new HttpError(400, result.error, result.code);
      sendJson(res, 201, { workflow: result.workflow });
      return;
    }

    if (pathname === '/api/workflows/import' && method === 'POST') {
      const body = await readJsonBody(req);
      const result = core.workflows.importOne(body, { harnessIds: knownHarnessIds() });
      if (!result.ok) throw new HttpError(400, result.error, result.code);
      sendJson(res, 201, { workflow: result.workflow, renamed: result.renamed === true });
      return;
    }

    // 运行预演（U01）：与启动走同一个 prepareWorkflowRun，只是不启动进程。
    // 草稿可能还没保存：用同一套归一化构造临时模板，预演不落盘、不产生运行。
    if (pathname === '/api/workflows/preview' && method === 'POST') {
      const body = await readJsonBody(req);
      const design = body.design && typeof body.design === 'object' ? body.design : null;
      if (!design || !design.graph || !Array.isArray(design.graph.tasks)) {
        throw new HttpError(400, '缺少可预演的设计图', 'design_required');
      }
      const template = normalizeTemplate({
        name: typeof design.name === 'string' && design.name ? design.name : '未命名模板',
        description: design.description,
        defaults: design.defaults,
        params: design.params,
        promptTemplate: design.promptTemplate,
        graph: design.graph,
      }, { id: typeof body.templateId === 'string' ? body.templateId : '' });
      sendJson(res, 200, previewWorkflowRun(core, template, {
        params: body.params && typeof body.params === 'object' ? body.params : {},
      }));
      return;
    }

    const workflowMatch = /^\/api\/workflows\/(wf_[a-z0-9]{8,16})(\/copy|\/export|\/run)?$/.exec(pathname);
    if (workflowMatch) {
      const workflowId = workflowMatch[1];
      const action = workflowMatch[2] || '';
      const template = core.workflows.get(workflowId);
      if (!template) throw new HttpError(404, '找不到这个工作流模板', 'workflow_missing');

      if (!action && method === 'GET') {
        sendJson(res, 200, { workflow: template });
        return;
      }

      if (!action && method === 'PATCH') {
        const body = await readJsonBody(req);
        const result = core.workflows.update(workflowId, body, { harnessIds: knownHarnessIds() });
        if (!result.ok) throw new HttpError(400, result.error, result.code);
        sendJson(res, 200, { workflow: result.workflow });
        return;
      }

      if (!action && method === 'DELETE') {
        const result = core.workflows.remove(workflowId);
        if (!result.ok) throw new HttpError(404, result.error, result.code);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (action === '/copy' && method === 'POST') {
        const result = core.workflows.copy(workflowId, { harnessIds: knownHarnessIds() });
        if (!result.ok) throw new HttpError(400, result.error, result.code);
        sendJson(res, 201, { workflow: result.workflow });
        return;
      }

      if (action === '/export' && method === 'GET') {
        const result = core.workflows.exportOne(workflowId);
        if (!result.ok) throw new HttpError(404, result.error, result.code);
        // 作为附件下载，文件名带模板名：导出的东西要能被人认出来。
        // 文件名只能放 ASCII——HTTP 头里出现中文，Node 会直接抛
        // ERR_INVALID_CHAR，整个导出变成 500。中文名退化成 id。
        const safeName = String(template.name || '')
          .replace(/[^A-Za-z0-9_-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 40);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="workflow-${safeName || workflowId}.json"`,
        });
        res.end(JSON.stringify(result.document, null, 2));
        return;
      }

      if (action === '/run' && method === 'POST') {
        const body = await readJsonBody(req);
        // 校验与启动走 launchWorkflow：触发器用的是同一个入口，两边不会分叉。
        const { run } = await launchWorkflow(core, template, body);
        sendJson(res, 201, { run });
        return;
      }

      throw new HttpError(405, '这个模板不支持该操作', 'method_not_allowed');
    }

    if (pathname === '/api/update/check' && method === 'GET') {
      const now = Date.now();
      const force = url.searchParams.get('refresh') === '1';
      if (!force && updateChecked && now - updateCheckAt < 30_000) {
        sendJson(res, 200, { ...updateChecked, app: { version: APP_VERSION } });
        return;
      }
      try {
        updateChecked = await checkForUpdate(APP_VERSION);
        updateCheckAt = now;
      } catch (error) {
        // 网络失败不是致命错误：界面只需要一句可读的原因，不要把 GitHub 的
        // 原始响应或本机网络细节拼进去。
        throw new HttpError(502, `检查更新失败：${error?.message || '网络不可用'}`, 'update_check_failed');
      }
      sendJson(res, 200, { ...updateChecked, app: { version: APP_VERSION } });
      return;
    }

    if (pathname === '/api/update/apply' && method === 'POST') {
      if (!appRuntime.canUpdate) {
        throw new HttpError(501, '当前运行方式不支持自动更新', 'update_unsupported');
      }
      if (updateApplying) {
        throw new HttpError(409, '更新正在进行中', 'update_busy');
      }
      // 闸门必须在这里就关上，不能等到「查完最新版」之后。
      // 检查更新要打一次网络；两个请求同时到达时都能通过上面那行判断，
      // 等它们各自回来再置位，两次 cpSync 就叠在同一个 appDir 上，
      // 而先完成的那次会在 600ms 后 app.exit(0)——把另一次正写到一半的进程
      // 直接杀掉，留下既不是旧版也不是新版、还没有回滚的目录。
      updateApplying = true;
      // 重启时锁要一直保持到进程退出，不然后台窗口在这 600ms 里还能再进来一次。
      let releaseLock = true;
      try {
        // 不信任客户端传来的版本号：重新查一次 GitHub，确保要装的就是最新版。
        const info = await checkForUpdate(APP_VERSION).catch((error) => {
          throw new HttpError(502, `检查更新失败：${error?.message || '网络不可用'}`, 'update_check_failed');
        });
        if (!info.hasUpdate || !info.latest) {
          throw new HttpError(409, '当前已是最新版本', 'already_latest');
        }
        const applied = await applyUpdate({
          packaged: appRuntime.packaged,
          appRoot: appRuntime.appRoot,
          appDir: appRuntime.appDir,
          release: info.latest,
          log: (line) => console.log(`[icolink] 更新：${line}`),
        });
        updateChecked = null;
        if (appRuntime.restart) releaseLock = false;
        sendJson(res, 200, {
          ok: true,
          version: applied.version,
          mode: applied.mode,
          restarting: Boolean(appRuntime.restart),
        });
        // 先把响应写出去，再重启；否则前端只会看到连接被重置。
        if (appRuntime.restart) setTimeout(() => appRuntime.restart(), 600);
        return;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(500, `更新失败：${error?.message || error}`, 'update_failed');
      } finally {
        if (releaseLock) updateApplying = false;
      }
    }

    if (pathname === '/api/secrets' && method === 'PATCH') {
      const body = await readJsonBody(req);
      const key = typeof body.key === 'string' ? body.key : '';
      const result = core.config.setSecret(key, typeof body.value === 'string' ? body.value : '');
      if (!result) throw new HttpError(400, '不支持的密钥名', 'invalid_secret');
      // 只回「是否已配置」，密钥本身不回传。
      sendJson(res, 200, { secrets: core.config.secretsSummary() });
      return;
    }

    if (pathname === '/api/detect' && method === 'POST') {
      // 探测现在是并发异步的，不再独占事件循环，但也没必要让重复点击
      // 叠加成一堆子进程。同一时刻只跑一次，后来者复用在跑的那次结果。
      if (!detectInflight) {
        detectInflight = (async () => {
          await new Promise((resolve) => setImmediate(resolve));
          clearDetectCache();
          return (await core.config.listHarnessesAsync()).map(publicHarness);
        })().finally(() => {
          detectInflight = null;
        });
      }
      sendJson(res, 200, { harnesses: await detectInflight });
      return;
    }

    if (pathname === '/api/settings' && method === 'PATCH') {
      const body = await readJsonBody(req);
      const before = core.config.settings.historyRetentionRuns;
      const beforeAudit = core.config.settings.auditRetentionDays;
      const beforeFull = core.config.settings.allowFullAccess === true;
      // 沙箱与资源上限的「降级」比开完全访问更隐蔽：required→off 之后每次
      // 运行都裸跑，而界面上只是少了一行提示。变更必须进审计。
      const beforeSandbox = core.config.settings.sandbox?.mode || 'off';
      const beforeLimits = core.config.settings.resourceLimits?.mode || 'off';
      const beforeRoots = Array.isArray(core.config.settings.workspaceRoots)
        ? core.config.settings.workspaceRoots.length
        : 0;
      const settings = core.config.updateSettings(body);
      // 保留策略改完当场生效（P-301）。只写配置文件的话，用户看到的是
      // 「保存成功，但历史还是 40 条」，下次启动才变。
      let retention = null;
      if (settings.historyRetentionRuns !== before) {
        retention = core.store.setRetention({ maxRuns: settings.historyRetentionRuns });
      }
      // 审计保留（A-410）同理：改小了要当场删，否则用户以为已经清了。
      let auditPruned = null;
      if (settings.auditRetentionDays !== beforeAudit && core.audit) {
        core.audit.retentionDays = settings.auditRetentionDays;
        auditPruned = core.audit.prune();
      }
      // 权限开关的变更进审计（A-410 第 5 条）。只记「改了什么」，
      // 不记路径原文——审计文件要能长期保留。
      if (core.audit) {
        if (settings.allowFullAccess !== beforeFull) {
          core.audit.append({
            type: 'perm',
            event: 'perm.change',
            reason: 'allowFullAccess',
            detail: {
              before: beforeFull,
              after: settings.allowFullAccess === true,
              roots: Array.isArray(settings.workspaceRoots) ? settings.workspaceRoots.length : 0,
            },
          });
        }
        const afterSandbox = settings.sandbox?.mode || 'off';
        if (afterSandbox !== beforeSandbox) {
          core.audit.append({
            type: 'perm',
            event: 'perm.change',
            reason: 'sandbox.mode',
            detail: {
              before: beforeSandbox,
              after: afterSandbox,
              allowNetwork: settings.sandbox?.allowNetwork !== false,
            },
          });
        }
        const afterLimits = settings.resourceLimits?.mode || 'off';
        if (afterLimits !== beforeLimits) {
          core.audit.append({
            type: 'perm',
            event: 'perm.change',
            reason: 'resourceLimits.mode',
            detail: {
              before: beforeLimits,
              after: afterLimits,
              roots: Array.isArray(settings.workspaceRoots) ? settings.workspaceRoots.length : 0,
            },
          });
        }
        const afterRoots = Array.isArray(settings.workspaceRoots) ? settings.workspaceRoots.length : 0;
        if (afterRoots !== beforeRoots) {
          // 只记数量：工作区根就是「谁的家目录」，原文不该落进长期文件。
          core.audit.append({
            type: 'perm',
            event: 'perm.change',
            reason: 'workspaceRoots',
            detail: { before: beforeRoots, after: afterRoots },
          });
        }
      }
      // 调小会立刻删除超出部分：把删了多少条明确回给界面，而不是让用户猜。
      sendJson(res, 200, { settings, retention, audit: auditPruned });
      return;
    }

    if (pathname === '/api/harnesses' && method === 'POST') {
      const body = await readJsonBody(req);
      const harness = core.config.addCustom(body);
      if (!harness) throw new HttpError(400, '名称与启动命令不能为空', 'invalid_harness');
      sendJson(res, 201, { harness: publicHarness(core.config.findHarness(harness.id)) });
      return;
    }

    // 能力自检（O-203 / O-204）。
    //
    // GET 走缓存：详情页每次打开都请求一次，重复读 help 会白起十个子进程。
    // POST 强制重测：用户刚升级完 CLI 时，缓存里的版本号已经对不上了。
    // ?refresh=1 与 POST 等价，方便用 curl 触发而不必构造空 body。
    const capsMatch = /^\/api\/harnesses\/([A-Za-z0-9_-]{1,40})\/capabilities$/.exec(pathname);
    if (capsMatch && (method === 'GET' || method === 'POST')) {
      const force = method === 'POST' || url.searchParams.get('refresh') === '1';
      const result = await core.config.probeHarnessCapabilities(capsMatch[1], { refresh: force });
      if (!result) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      sendJson(res, 200, result);
      return;
    }

    // 运行时自检（O-204）：发一句最小指令，验证「能启动」之外还能真的跑通。
    // 这是一次真实模型调用，必须显式 POST，绝不能挂在 GET 上被轮询误触发。
    const selfCheckMatch = /^\/api\/harnesses\/([A-Za-z0-9_-]{1,40})\/self-check$/.exec(pathname);
    if (selfCheckMatch && method === 'POST') {
      const harness = core.config.findHarness(selfCheckMatch[1]);
      if (!harness) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      if (!harness.detected) throw new HttpError(400, '先安装并让 icolink 检测到这个 Harness', 'not_detected');
      // 跑在第一个已授权目录里：自检本身不写文件，但仍然不能给它一个没授权的 cwd。
      const cwd = core.config.settings.workspaceRoots[0] || process.cwd();
      // 自检也是一次真实的模型调用，不能因为「只是诊断」就绕过沙箱策略：
      // 设置成 required 的机器上，点一下自检就会起一个未隔离的 CLI。
      const sandboxPolicy = resolveSandboxPolicy({ requested: core.config.settings.sandbox });
      if (sandboxPolicy.ok === false) {
        throw new HttpError(409, `自检同样需要沙箱：${sandboxPolicy.reason}`, 'sandbox_unavailable');
      }
      const baseExecute = core.orchestrator.execute;
      const execute = sandboxPolicy.mode === 'enforced'
        ? (args) => baseExecute({
          ...args,
          sandbox: { policy: sandboxPolicy, readOnlyRoots: [path.join(cwd, '.git')] },
        })
        : baseExecute;
      const result = await core.config.selfCheckHarness(selfCheckMatch[1], {
        execute,
        cwd,
        timeoutMs: 60_000,
      });
      if (!result) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      sendJson(res, 200, result);
      return;
    }

    const modelsMatch = /^\/api\/harnesses\/([A-Za-z0-9_-]{1,40})\/models$/.exec(pathname);
    if (modelsMatch && method === 'GET') {
      const harness = core.config.findHarness(modelsMatch[1]);
      if (!harness) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      // 探测本身只跑 help / list / 一次 GET，但 codebuddy 的 help 要加载十几 MB
      // 的 bundle，所以默认吃缓存（10 分钟）。?refresh=1 用于用户点「重新读取」时强制重跑。
      // 密钥只进这一次请求头：模型清单接口普遍要鉴权，而它绝不能进日志。
      const result = await listModels(harness, {
        refresh: url.searchParams.get('refresh') === '1',
        secrets: core.config.runtimeSecrets(harness) || {},
        envPassthrough: harness.envPassthrough || [],
      });
      sendJson(res, 200, result);
      return;
    }

    const loginMatch = /^\/api\/harnesses\/([A-Za-z0-9_-]{1,40})\/login$/.exec(pathname);
    if (loginMatch && method === 'POST') {
      const harness = core.config.findHarness(loginMatch[1]);
      if (!harness) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      if (!harness.detected) throw new HttpError(400, '先安装并让 icolink 检测到这个 Harness', 'not_detected');
      const cwd = core.config.settings.workspaceRoots[0] || process.cwd();
      await openLoginTerminal(harness, cwd);
      console.log(`[icolink] 打开登录终端 · ${harness.name}`);
      sendJson(res, 200, { opened: true });
      return;
    }

    const harnessMatch = /^\/api\/harnesses\/([A-Za-z0-9_-]{1,40})$/.exec(pathname);
    if (harnessMatch && method === 'PATCH') {
      const body = await readJsonBody(req);
      const id = harnessMatch[1];
      // 自定义 Harness 改的是配置本体，内置的只记一份覆盖项。
      if (core.config.isCustom(id)) {
        const updated = core.config.updateCustom(id, body);
        if (!updated) throw new HttpError(400, '名称与启动命令不能为空', 'invalid_harness');
        sendJson(res, 200, { harness: publicHarness(core.config.findHarness(id)) });
        return;
      }
      const override = core.config.updateOverride(id, body);
      if (!override) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      sendJson(res, 200, { harness: publicHarness(core.config.findHarness(id)) });
      return;
    }
    if (harnessMatch && method === 'DELETE') {
      const removed = core.config.removeCustom(harnessMatch[1]);
      if (!removed) throw new HttpError(404, '找不到这个自定义 Harness', 'harness_missing');
      sendEmpty(res, 204);
      return;
    }

    if (pathname === '/api/upload' && method === 'POST') {
      // 落点必须由服务端按工作区白名单决定，不能让客户端指定任意目录：
      // 这是整个应用里唯一「外部内容直接写盘」的入口。
      // 注意：上传不接受「完全访问」授权。它是运行之外的独立动作，没有
      // 「这一次任务」的上下文；把单次授权借给附件落盘等于绕过授权记录。
      const roots = core.config.settings.workspaceRoots;
      const uploadStartedAt = Date.now();
      const result = await handleUpload(req, {
        // 返回 { real, root }：uploads 落盘前要用 root 再核对一次归属，
        // 而不是只信「刚才有人校验过」。
        // 附件只落在工作区内；完全访问是 run 级授权，不对上传生效。
        resolveCwd: (value) => authorizeCwd(value || roots[0] || process.cwd(), roots),
      }).catch((error) => {
        const code = error?.code;
        // 只记原因和耗时：日志经常被贴进 issue，文件名和内容都不该出现在这里。
        console.warn(`[icolink] 上传失败 ${code || 'unknown'} · ${Date.now() - uploadStartedAt}ms`);
        if (code === 'too_large') {
          throw new HttpError(413, `附件总量超过上限（${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB）`, 'upload_too_large');
        }
        if (code === 'bad_content_type') {
          throw new HttpError(415, '上传格式不正确', 'upload_bad_type');
        }
        if (code === 'no_files') {
          throw new HttpError(400, '没有收到任何文件', 'upload_empty');
        }
        if (code === 'unsafe_upload_path') {
          // 上传目录里出现了符号链接 / Junction，或者 realpath 跑出了工作区。
          // 这是必须让用户知道的拒绝，不能降级成「悄悄跳过」。
          throw new HttpError(403, '上传目录包含链接或不在工作区内，已拒绝写入', 'upload_unsafe_path');
        }
        if (code === 'upload_dir_unsafe') {
          // 整个目录在这一批的写入过程中被换掉：中止整批，而不是逐条跳过
          // 之后返回一个「201 + 空列表」。
          throw new HttpError(403, '上传目录在写入过程中被替换为链接，已中止这次上传', code);
        }
        if (code === 'upload_target_invalid') {
          throw new HttpError(403, '无法确定上传落点：工作目录不可用', 'upload_target_invalid');
        }
        if (code === 'upload_quota_exceeded') {
          // 507：这不是请求有错，是工作区里的上传目录装满了。清理旧批次后可重试。
          throw new HttpError(507, error.message, code);
        }
        if (code === 'upload_aborted') {
          throw new HttpError(400, '客户端在传完之前断开了', 'upload_aborted');
        }
        if (code === 'upload_busy') {
          // 队列满或排队超时：429 让客户端知道「过一会儿再来」，而不是当成请求有错。
          throw new HttpError(429, error.message, 'upload_busy');
        }
        if (code === 'upload_idle_timeout' || code === 'upload_total_timeout' || code === 'upload_stream_error') {
          throw new HttpError(408, error.message, code);
        }
        if (typeof code === 'string' && code.startsWith('multipart_')) {
          throw new HttpError(400, error.message, code);
        }
        throw error;
      });
      // 登记到产物索引（P-304）：附件在响应里只是一段 JSON，刷新页面就没了；
      // 登记之后它才有可查询的类型、大小、哈希与预览入口。
      // 登记失败不能让上传变成失败——文件已经落盘，丢的是元数据而不是文件。
      if (core.artifacts) {
        try {
          result.files = await core.artifacts.registerUploads(result.files);
        } catch (error) {
          console.warn(`[icolink] 附件元数据没有登记：${error?.message || error}`);
        }
      }
      console.log(`[icolink] 收到附件 ${result.files.length} 个 · ${result.dir} · ${Date.now() - uploadStartedAt}ms`);
      sendJson(res, 201, result);
      return;
    }

    // 产物索引（P-304 / P-306）。三条只读入口：
    //   GET /api/artifacts?runId=…        列出某次运行（或全部）的产物元数据
    //   GET /api/artifacts/:id            单条元数据
    //   GET /api/artifacts/:id/preview    分页读正文
    if (pathname === '/api/artifacts' && method === 'GET') {
      const runId = url.searchParams.get('runId') || '';
      const scope = url.searchParams.get('scope') || '';
      if (runId && !/^run_[A-Za-z0-9_-]{4,60}$/.test(runId)) {
        throw new HttpError(400, 'runId 不合法', 'run_id_invalid');
      }
      sendJson(res, 200, {
        artifacts: core.artifacts.list({ runId, scope }),
        stats: core.artifacts.stats(),
      });
      return;
    }

    // 输入材料的正文预览（A-408）：界面要能让用户看到「系统到底读出了什么」。
    // 一次只取一份、按次读：正文可能几十万字，塞进运行快照会把推送撑爆。
    // 单步全文（C03-3）：运行快照每步只带 6000 字，长输出要点一下拿全。
    const stepOutputMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,60})\/steps\/([A-Za-z0-9_-]{1,40})\/output$/.exec(pathname);
    if (stepOutputMatch && method === 'GET') {
      const runId = stepOutputMatch[1];
      const stepId = stepOutputMatch[2];
      const run = core.store.get(runId)
        || core.store.storage?.readRun?.(runId)
        || null;
      if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const step = (Array.isArray(run.steps) ? run.steps : []).find((item) => item.id === stepId)
        || (run.synthesis?.id === stepId ? run.synthesis : null);
      if (!step) throw new HttpError(404, '找不到这一步', 'step_missing');
      const output = typeof step.output === 'string' ? step.output : '';
      sendJson(res, 200, {
        id: stepId,
        output,
        length: output.length,
        truncated: step.truncated === true,
      });
      return;
    }

    // 材料原文件（C03-3）：只服务这次运行登记过的对象，不能变成任意文件读取。
    const materialRawMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,60})\/materials\/(M\d{1,2})\/raw$/.exec(pathname);
    if (materialRawMatch && method === 'GET') {
      const runId = materialRawMatch[1];
      const materialId = materialRawMatch[2];
      const run = core.store.get(runId)
        || core.store.storage?.readRun?.(runId)
        || null;
      if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const item = (Array.isArray(run.materials) ? run.materials : [])
        .find((entry) => entry.id === materialId);
      if (!item) throw new HttpError(404, '找不到这份材料', 'material_missing');
      // 材料里存的是相对本次运行 cwd 的路径；从登记到预览之间文件还可能被换成
      // 符号链接。直接 stat 会落到服务进程的 cwd 上，所以必须重新解析并复核归属。
      const resolved = resolveMaterialFile(item, { cwd: run.cwd });
      if (!resolved.ok) {
        throw resolved.code === 'outside'
          ? new HttpError(403, resolved.reason, 'material_forbidden')
          : new HttpError(404, resolved.reason, 'material_missing');
      }
      if (resolved.size > 64 * 1024 * 1024) {
        throw new HttpError(413, '材料文件超过 64 MB，界面上不预览', 'material_too_large');
      }
      const type = typeof item.mediaType === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(item.mediaType)
        ? item.mediaType
        : 'application/octet-stream';
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': type,
        'Content-Length': resolved.size,
        'Cache-Control': 'no-store',
      });
      createReadStream(resolved.real).on('error', () => {
        try {
          res.destroy();
        } catch {
          // 客户端已经断了。
        }
      }).pipe(res);
      return;
    }

    const materialMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,60})\/materials\/(M\d{1,2})\/text$/.exec(pathname);
    if (materialMatch && method === 'GET') {
      const [, materialRunId, materialId] = materialMatch;
      const materialRun = core.store.get(materialRunId)
        || core.store.storage?.readRun?.(materialRunId)
        || null;
      if (!materialRun) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const material = (Array.isArray(materialRun.materials) ? materialRun.materials : [])
        .find((item) => item.id === materialId);
      if (!material) throw new HttpError(404, '这次运行没有这份材料', 'material_missing');
      const result = readMaterialText(material, { cwd: materialRun.cwd, maxChars: 20_000 });
      // 没有正文不是 404：它是材料的一个状态（图片、空解析、文件已不在），
      // 界面要照着 reason 说明，而不是显示一个「请求失败」。
      sendJson(res, 200, {
        material,
        text: result.text,
        truncated: result.truncated,
        path: result.path,
        reason: result.reason,
      });
      return;
    }

    const artifactMatch = /^\/api\/artifacts\/(art_[a-f0-9]{16})(\/preview|\/download)?$/.exec(pathname);
    if (artifactMatch && method === 'GET') {
      const artifactId = artifactMatch[1];
      // 下载原件：预览只读前 2 MB，全文从这里取。流式发送，不把整份文件
      // 读进内存；边界检查与预览共用同一套（授权根 / 链接 / inode）。
      if (artifactMatch[2] === '/download') {
        try {
          const { artifact, file, size } = await core.artifacts.artifactFile(artifactId);
          const name = path.basename(String(artifact?.name || artifact?.path || 'artifact'))
            .replace(/[\r\n"\\]/g, '_');
          const encoded = encodeURIComponent(name)
            .replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(size),
            'Content-Disposition': `attachment; filename="artifact"; filename*=UTF-8''${encoded}`,
            'Cache-Control': 'no-store',
          });
          const stream = createReadStream(file);
          stream.on('error', () => res.destroy());
          stream.pipe(res);
        } catch (error) {
          throw asHttpError(error);
        }
        return;
      }
      if (artifactMatch[2]) {
        try {
          // 只传用户真正给了的参数：`get()` 在没有该参数时返回 null，
          // 而 Number(null) === 0 会被夹成最小页长 200，悄悄改变默认值。
          const offset = url.searchParams.get('offset');
          const limit = url.searchParams.get('limit');
          const page = await core.artifacts.preview(artifactId, {
            ...(offset == null ? {} : { offset }),
            // 上限由产物层再夹一次：路由这一层不做「信任客户端」的假设。
            ...(limit == null ? {} : { limit }),
          });
          sendJson(res, 200, page);
        } catch (error) {
          throw asHttpError(error);
        }
        return;
      }
      const artifact = core.artifacts.get(artifactId);
      if (!artifact) throw new HttpError(404, '找不到这个产物', 'artifact_not_found');
      sendJson(res, 200, { artifact });
      return;
    }

    if (pathname === '/api/run' && method === 'POST') {
      checkRate(req);
      const body = await readJsonBody(req);
      // 项目（P-309）：先把「这次运行属于哪个项目、能用哪些目录」定下来。
      // 项目只能收窄全局范围，所以这里校验过一次，orchestrator 再按全局根
      // 校验第二次——两次都过，才说明 cwd 既在全局白名单里、也在项目范围内。
      // 非字符串不能被当成「没给」：123 会静默退化成一次全局根运行。
      const rawProjectId = body.projectId;
      if (rawProjectId !== undefined && rawProjectId !== null && typeof rawProjectId !== 'string') {
        throw new HttpError(400, '项目 id 必须是字符串', 'project_id_invalid');
      }
      const projectId = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
      let project = null;
      if (projectId) {
        if (!/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
          throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
        }
        project = core.projects.get(projectId);
        if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
        if (project.archivedAt) {
          throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
        }
      }
      const globalRoots = core.config.settings.workspaceRoots;
      const roots = project ? core.projects.rootsFor(project, globalRoots) : globalRoots;
      if (!roots.length) {
        throw new HttpError(
          409,
          project
            ? '项目的文件范围已失效（全局工作区里已没有这些目录），请编辑项目后重试'
            : '没有可用的工作目录：请先在设置里添加一个具体目录',
          project ? 'project_roots_empty' : 'roots_empty',
        );
      }
      const runCwd = authorizeCwd(body.cwd || project?.cwd || roots[0], roots).real;
      // imports / dependsOnRuns 传了但不是数组时不能当成「没给」：用户以为
      // 共享已生效，实际运行一条都没引用。这里与编排层各校验一次。
      if (body.imports !== undefined && body.imports !== null && !Array.isArray(body.imports)) {
        throw new HttpError(400, 'imports 必须是共享授权编号的数组', 'share_imports_invalid');
      }
      if (body.dependsOnRuns !== undefined && body.dependsOnRuns !== null && !Array.isArray(body.dependsOnRuns)) {
        throw new HttpError(400, 'dependsOnRuns 必须是运行 id 的数组', 'dependency_invalid');
      }
      const run = await core.orchestrator.start({
        prompt: body.prompt,
        harnessIds: body.harnessIds,
        mode: body.mode,
        cwd: runCwd,
        projectId: project?.id || '',
        rounds: body.rounds,
        synthesize: body.synthesize,
        synthesizerId: body.synthesizerId,
        timeoutMs: body.timeoutMs,
        // 主管两次规划失败后的处置：默认 stop，只有显式传 broadcast 才退回旧行为。
        // 不转发它，`orchestrator` 里那条广播分支就成了没有入口的死代码。
        planFallback: body.planFallback,
        // 本次协作用哪几个模型：{ harnessId: modelId }。优先级高于配置里的
        // override.model，只影响这一次运行，不改用户已保存的设置。
        models: body.models,
        // 完全访问是「单次运行」的申请：设置里允许 + 本次显式确认，两件缺一不可。
        // 授权结果会写进 run.permission，跑完就结束，不留任何全局状态。
        fullAccess: body.fullAccess === true,
        acknowledgeFullAccess: body.acknowledgeFullAccess === true,
        // 本次是否额外跑一次模型评审（O-208）。设置里打开过就默认带上，
        // 单次请求也可以显式关掉——它是额外一次 CLI 调用，要让人有得选。
        qualityModelReview: body.qualityModelReview === true,
        // 跨项目共享（A-409）：只接受共享授权编号。解析、归属校验与只读挂载
        // 都在编排层做；这里原样转发，越权不会因为路由没看懂而被放行。
        imports: Array.isArray(body.imports) ? body.imports : undefined,
        // 跨项目任务依赖（A-409）：等这些运行结束再开始。
        dependsOnRuns: Array.isArray(body.dependsOnRuns) ? body.dependsOnRuns : undefined,
        // 输入材料（A-408）：这里只收敛形状，路径是否在工作目录内由编排层
        // 用 realpath 校验——越界的材料会被拒绝，不会靠前端自觉。
        // 超过上限**直接拒绝**，不静默切片：切掉的第 13 份既不在清单里、
        // 也没有任何提示，正好违反「不允许静默忽略输入材料」。
        materials: Array.isArray(body.materials)
          ? (() => {
            if (body.materials.length > 12) {
              throw new HttpError(
                400,
                `一次最多带 12 份材料，本次 ${body.materials.length} 份；请分批或把长文档放进工作区`,
                'materials_too_many',
              );
            }
            return body.materials.map((item) => ({
              path: typeof item?.path === 'string' ? item.path : '',
              name: typeof item?.name === 'string' ? item.name : '',
              textPath: typeof item?.textPath === 'string' ? item.textPath : '',
              textStatus: typeof item?.textStatus === 'string' ? item.textStatus : '',
              kind: typeof item?.kind === 'string' ? item.kind : '',
              mediaCategory: typeof item?.mediaCategory === 'string' ? item.mediaCategory : '',
              mediaType: typeof item?.mediaType === 'string' ? item.mediaType : '',
            }));
          })()
          : undefined,
      });
      console.log(`[icolink] 新运行 ${run.id} · ${run.mode} · ${Array.isArray(body.harnessIds) ? body.harnessIds.length : 0} 个 Harness · 指令 ${String(run.prompt || '').length} 字`);
      sendJson(res, 201, { run: publicRun(run) });
      return;
    }

    // 分支（P-303）：改指令 / 执行者 / 模式 / 轮数，另起一支；原运行只读。
    const branchMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/branch$/.exec(pathname);
    if (branchMatch && method === 'POST') {
      const body = await readJsonBody(req);
      // 分支可以换 cwd，但不能换到项目范围之外；归档项目也不能借分支继续跑。
      const parent = core.store.get(branchMatch[1]);
      if (parent) assertProjectScope(core, parent.projectId, body.cwd || parent.cwd);
      const run = await core.orchestrator.branchRun(branchMatch[1], {
        prompt: typeof body?.prompt === 'string' ? body.prompt : '',
        harnessIds: Array.isArray(body?.harnessIds)
          ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
          : [],
        mode: typeof body?.mode === 'string' ? body.mode : '',
        rounds: body?.rounds,
        cwd: typeof body?.cwd === 'string' ? body.cwd : '',
        note: typeof body?.note === 'string' ? body.note : '',
      });
      sendJson(res, 201, { run: publicRun(run) });
      return;
    }

    // 续跑（P-302）：只重跑没完成的任务，已完成成果以材料引用注入。
    // 单独一条路由：它的语义是「从历史继续」，不是「再发一次指令」。
    const resumeMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/resume$/.exec(pathname);
    if (resumeMatch && method === 'POST') {
      const body = await readJsonBody(req);
      // 续跑沿用父运行的 cwd：项目范围后来被收窄时，旧目录可能已经不在范围内。
      const parent = core.store.get(resumeMatch[1]);
      if (parent) assertProjectScope(core, parent.projectId, parent.cwd);
      const run = await core.orchestrator.resumeRun(resumeMatch[1], {
        harnessIds: Array.isArray(body?.harnessIds)
          ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
          : [],
        note: typeof body?.note === 'string' ? body.note : '',
      });
      sendJson(res, 201, { run: publicRun(run) });
      return;
    }

    // 人工接管（O-206）：对失败任务另起一次单任务运行。
    // 放在 runMatch 之前：它的路径多一段，用同一个正则硬套会把 taskId 吞掉。
    const retryMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/tasks\/([A-Za-z0-9_-]{1,40})\/retry$/.exec(pathname);
    if (retryMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const original = core.store.get(retryMatch[1]);
      if (original) assertProjectScope(core, original.projectId, original.cwd);
      const run = await core.orchestrator.retryTask(retryMatch[1], retryMatch[2], {
        note: typeof body?.note === 'string' ? body.note : '',
        harnessId: typeof body?.harnessId === 'string' ? body.harnessId : '',
      });
      sendJson(res, 201, { run: publicRun(run) });
      return;
    }

    // 重跑指定节点（A-404 第 13 条）：节点与它的下游一起重跑，上游成果复用。
    // 放在 runMatch 之前，理由同 retry：路径多一段。
    const rerunMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/tasks\/([A-Za-z0-9_-]{1,40})\/rerun$/.exec(pathname);
    if (rerunMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const original = core.store.get(rerunMatch[1]);
      if (original) assertProjectScope(core, original.projectId, original.cwd);
      const run = await core.orchestrator.rerunTask(rerunMatch[1], rerunMatch[2], {
        note: typeof body?.note === 'string' ? body.note : '',
        harnessIds: Array.isArray(body?.harnessIds)
          ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
          : [],
      });
      sendJson(res, 201, { run: publicRun(run) });
      return;
    }

    /* ── Agent 性能统计（P-310） ───────────────────────── */

    if (pathname === '/api/stats' && method === 'GET') {
      const projectId = url.searchParams.get('projectId') || '';
      if (projectId && !/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
        throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
      }
      const daysParam = url.searchParams.get('days');
      const days = daysParam == null || daysParam === '' ? 30 : Number(daysParam);
      // 统计要覆盖**磁盘上保留的全部历史**（P-310），不是内存里最近那 40 条：
      // 「过去 90 天这个 Agent 表现如何」读内存窗口只会得到一个假的完整性。
      // 索引条目没有任务与步骤，所以仍然读完整记录——代价是一次目录扫描，
      // 只在用户打开统计页时发生。
      const history = core.store.historyRuns();
      const runs = history.runs;
      const stats = buildStats(runs, {
        from: url.searchParams.get('from') || '',
        to: url.searchParams.get('to') || '',
        days: Number.isFinite(days) ? days : 30,
        projectId,
        // 把「这次统计读的是什么范围」一起带出去：数据完整性是统计的一部分，
        // 只报比率不报覆盖范围，等于让用户相信自己没看到的那部分。
        coverage: {
          retentionRuns: core.config.settings.historyRetentionRuns,
          scanned: runs.length,
          degraded: history.degraded,
          reason: history.reason || '',
        },
      });
      sendJson(res, 200, { stats });
      return;
    }

    /* ── 审计流（A-410） ───────────────────────────────── */

    if (pathname === '/api/audit' && method === 'GET') {
      // 没有审计目录（旧数据目录 / 假 core）时给空页，不要 404：
      // 界面拿到 404 只会显示「加载失败」，而真实情况是「还没有记录」。
      const auditDir = core.audit?.dir || '';
      const result = readAudit(auditDir, {
        from: url.searchParams.get('from') || '',
        to: url.searchParams.get('to') || '',
        type: url.searchParams.get('type') || '',
        event: url.searchParams.get('event') || '',
        runId: url.searchParams.get('runId') || '',
        harnessId: url.searchParams.get('harnessId') || '',
        projectId: url.searchParams.get('projectId') || '',
        outcome: url.searchParams.get('outcome') || '',
        q: url.searchParams.get('q') || '',
        limit: url.searchParams.get('limit') || 200,
        cursor: url.searchParams.get('cursor') || '',
        // 读侧也掩码（旧文件/被改过的文件不可信）。
        home: core.audit?.home || '',
        roots: core.audit?.roots || [],
      });
      // MCP 的调用与权限变更在另一份文件里（McpAuditLog），这里按需合并。
      // 只在明确要求时合并：两条流的时间线交织后，游标分页的语义会变，
      // 不能让默认查询悄悄换一种排序。
      if (url.searchParams.get('mcp') === '1') {
        const mcpFile = core.config?.file
          ? path.join(path.dirname(core.config.file), 'mcp-audit.json')
          : '';
        // 过滤条件与文件流完全一致：只按 type 判的话，「最近 7 天」
        // 还能看到去年的 MCP 调用。
        const extra = readMcpAudit(mcpFile, { limit: 200 }).filter((record) => matchesAuditFilters(record, {
          from: url.searchParams.get('from') || '',
          to: url.searchParams.get('to') || '',
          type: url.searchParams.get('type') || '',
          event: url.searchParams.get('event') || '',
          runId: url.searchParams.get('runId') || '',
          harnessId: url.searchParams.get('harnessId') || '',
          projectId: url.searchParams.get('projectId') || '',
          outcome: url.searchParams.get('outcome') || '',
          q: url.searchParams.get('q') || '',
        }));
        // 分页只对审计文件流有效：MCP 那份没有游标。带上游标时再并入，
        // 每一页都会重复同一批 MCP 记录；所以只在第一页合并，并说明原因。
        if (url.searchParams.get('cursor')) {
          result.mcp = 0;
          result.mcpNote = 'mcp_pagination_unsupported';
        } else {
          result.records = [...result.records, ...extra]
            .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
          result.mcp = extra.length;
        }
      }
      sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/audit/status' && method === 'GET') {
      const status = core.audit?.status?.() || {
        dir: '', writable: false, files: 0, fileNames: [], bytes: 0, lastError: '',
      };
      // 观察者写坏了是「审计整体失效」，不能只让单条记录失败：
      // 把 store 侧的异常也带出来，界面与 CLI 才有得解释。
      sendJson(res, 200, { ...status, observerError: core.store?.observerError || '' });
      return;
    }

    if (pathname === '/api/audit/export' && method === 'GET') {
      const format = url.searchParams.get('format') === 'csv' ? 'csv' : 'jsonl';
      // 与成果导出共用一把锁：导出要读整份文件并拼字符串，两个并发请求
      // 能把内存和事件循环同时打满（审计导出以前完全没有闸）。
      const result = await withExportLock(async () => buildAuditExport(core.audit?.dir || '', {
        format,
        from: url.searchParams.get('from') || '',
        to: url.searchParams.get('to') || '',
        type: url.searchParams.get('type') || '',
        event: url.searchParams.get('event') || '',
        runId: url.searchParams.get('runId') || '',
        harnessId: url.searchParams.get('harnessId') || '',
        projectId: url.searchParams.get('projectId') || '',
        outcome: url.searchParams.get('outcome') || '',
        q: url.searchParams.get('q') || '',
        // 与查询侧同一套掩码：导出是数据离开这台机器的最后一道口。
        home: core.audit?.home || '',
        roots: core.audit?.roots || [],
        // 查询支持 ?mcp=1 时，导出也必须能拿到同一份数据——否则用户
        // 按同样的筛选条件导出，会得到一份少了 MCP 记录的「全量」。
        extraRecords: url.searchParams.get('mcp') === '1' && core.config?.file
          ? readMcpAudit(path.join(path.dirname(core.config.file), 'mcp-audit.json'), { limit: 200 })
          : [],
      }));
      const body = Buffer.from(result.text, 'utf8');
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': format === 'csv'
          ? 'text/csv; charset=utf-8'
          : 'application/x-ndjson; charset=utf-8',
        'Content-Length': body.length,
        // 文件名只含 ASCII（日期范围），与成果导出同一套理由：
        // Node 的 header 不接受非 Latin-1 字符。
        'Content-Disposition': `attachment; filename="${result.filename}"`,
        // 让界面能显示「这份导出是否被截断」，而不必解析文件。
        'X-Audit-Lines': String(result.lines),
        'X-Audit-Truncated': result.truncated ? '1' : '0',
        // 整份文件读不了（超上限/非普通文件）单独报：CSV 没有尾行承载它。
        'X-Audit-Unreadable': String(result.unreadable || 0),
        'X-Audit-Skipped': String(result.skipped || 0),
      });
      res.end(body);
      return;
    }

    /* ── 成果导出（P-307） ─────────────────────────────── */

    const runExportMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/export$/.exec(pathname);
    if (runExportMatch && method === 'POST') {
      const run = core.store.get(runExportMatch[1]);
      if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const body = await readJsonBody(req);
      if (Array.isArray(body.include) && body.include.length === 0) {
        throw new HttpError(400, '至少选择要导出的内容', 'export_include_empty');
      }
      await withExportLock(async () => {
        // 导出要带附件：先按需登记，失败不阻断元数据导出。
        try {
          await core.artifacts.indexRun(run);
        } catch {
          /* 没有附件元数据仍然可以导出报告与记录 */
        }
        const knowledge = core.orchestrator.knowledgeOf(run.id)?.entries || [];
        const bundle = await buildRunBundle({
          run,
          manager: core.artifacts,
          knowledge,
          include: body.include,
        });
        // 有项目归属的运行时，导出目录也要落在项目范围里；项目已不存在时
        // 不能退回全局根——那等于让一条旧记录重新获得更大的写权限。
        let extraRoots = null;
        if (run.projectId) {
          const project = core.projects.get(run.projectId);
          if (!project) throw new HttpError(409, '运行所属的项目已不存在', 'project_missing');
          extraRoots = core.projects.rootsFor(project, core.config.settings.workspaceRoots);
        }
        const dir = resolveExportDir(core, typeof body.dir === 'string' ? body.dir : '', extraRoots);
        const written = await writeBundle({
          entries: bundle.entries,
          dir,
          baseName: `icolink-${run.id}`,
        });
        sendExport(res, written, bundle.manifest);
      });
      return;
    }

    /* ── 共享工作空间（P-308） ─────────────────────────── */

    const workspaceMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/workspace(\/freeze|\/archive)?$/.exec(pathname);
    if (workspaceMatch) {
      const run = core.store.get(workspaceMatch[1]);
      if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const action = workspaceMatch[2] || '';

      if (!action && method === 'GET') {
        // 结束的运行第一次访问就冻结：用户「打开工作空间」这个动作，
        // 本身就是「把这次结果定下来」的时机。
        const result = await collectWorkspace(core, run, { freeze: isTerminal(run.state) });
        sendJson(res, 200, result);
        return;
      }

      if (action === '/freeze' && method === 'POST') {
        if (!isTerminal(run.state)) {
          throw new HttpError(409, '运行还没有结束，等它停下再冻结', 'run_not_terminal');
        }
        const result = await collectWorkspace(core, run, { freeze: true });
        sendJson(res, 200, result);
        return;
      }

      if (action === '/archive' && method === 'POST') {
        if (!isTerminal(run.state)) {
          throw new HttpError(409, '运行中不能归档条目', 'run_not_terminal');
        }
        const body = await readJsonBody(req);
        const kind = body.kind === 'files' ? 'files' : (body.kind === 'knowledge' ? 'knowledge' : '');
        if (!kind) {
          throw new HttpError(400, 'kind 只能是 knowledge 或 files', 'workspace_kind_invalid');
        }
        // 还没有冻结时先冻一份：归档必须作用在一份确定的快照上。
        await collectWorkspace(core, run, { freeze: true });
        const updated = core.workspaces.archive(run.id, {
          kind,
          id: typeof body.id === 'string' ? body.id : '',
          archived: body.archived !== false,
        });
        if (!updated) throw new HttpError(404, '找不到要归档的条目', 'workspace_entry_missing');
        sendJson(res, 200, { workspace: updated, frozen: true });
        return;
      }
    }

    const runMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})(\/stream|\/cancel|\/board|\/budget|\/knowledge|\/resume-plan|\/artifacts|\/workflow|\/events)?$/.exec(pathname);
    if (runMatch) {
      const runId = runMatch[1];
      const action = runMatch[2] || '';

      // 时间线向前翻页（U02）：快照只带最近 24 条，更早的按 seq 游标取。
      // 内存里最多留 MAX_EVENTS 条；更早的完整历史在审计里，这里如实说明。
      if (action === '/events' && method === 'GET') {
        const run = core.store.get(runId)
          || core.store.storage?.readRun?.(runId)
          || null;
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        const rawLimit = Number(url.searchParams.get('limit') ?? 50);
        const limit = Number.isFinite(rawLimit)
          ? Math.min(MAX_EVENTS, Math.max(1, Math.floor(rawLimit)))
          : 50;
        const beforeRaw = url.searchParams.get('before');
        const before = beforeRaw == null ? null : Number(beforeRaw);
        if (beforeRaw != null && !Number.isFinite(before)) {
          throw new HttpError(400, 'before 必须是事件序号', 'bad_cursor');
        }
        const all = (Array.isArray(run.events) ? run.events : []).map(publicEvent).filter(Boolean);
        const older = before == null ? all : all.filter((item) => item.seq < before);
        const page = older.slice(-limit);
        const hasMore = older.length > page.length;
        sendJson(res, 200, {
          events: page,
          nextBefore: hasMore && page.length ? page[0].seq : null,
          kept: all.length,
          capped: all.length >= MAX_EVENTS,
        });
        return;
      }

      if (action === '/stream' && method === 'GET') {
        const run = core.store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();

        let closed = false;
        const send = (event) => {
          if (closed) return;
          try {
            res.write(`${JSON.stringify(event)}\n`);
          } catch {
            closed = true;
          }
        };

        send({ t: 'run', run: publicRun(run) });
        if (isTerminal(run.state)) {
          send({ t: 'end', run: publicRun(run) });
          res.end();
          return;
        }

        const unsubscribe = core.store.subscribe(runId, send);
        const ping = setInterval(() => send({ t: 'ping' }), 15_000);
        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(ping);
          unsubscribe();
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }

      if (action === '/cancel' && method === 'POST') {
        const run = core.orchestrator.cancel(runId);
        sendJson(res, 200, { run: publicRun(run) });
        return;
      }

      if (action === '/budget' && method === 'POST') {
        // 预算用尽且策略是 ask 时，运行会挂起等这一个请求（O-210 第 8 条）。
        // 只接受两种动作：给钱继续，或者承认停下。别的写法一律当参数错，
        // 不能猜用户想干什么。
        const body = await readJsonBody(req);
        const decision = typeof body?.action === 'string' ? body.action.trim().toLowerCase() : '';
        if (decision === 'grant') {
          const result = core.orchestrator.grantBudget(runId, body?.limits || {});
          sendJson(res, 200, { run: publicRun(result.run), applied: result.applied });
          return;
        }
        if (decision === 'deny' || decision === 'stop') {
          const result = core.orchestrator.denyBudget(runId, typeof body?.reason === 'string' ? body.reason : '');
          sendJson(res, 200, { run: publicRun(result.run) });
          return;
        }
        throw new HttpError(400, 'action 只能是 grant 或 deny', 'budget_action_invalid');
      }

      if (action === '/knowledge' && method === 'POST') {
        // 人工核验（O-209 第 11 条）：把 Agent 提交的「待验证 / 草稿」变成
        // 可信结论，或者反过来标记争议。Agent 自己说了不算。
        const body = await readJsonBody(req);
        const entry = core.orchestrator.reviewKnowledge(runId, {
          id: typeof body?.id === 'string' ? body.id : '',
          action: typeof body?.action === 'string' ? body.action : '',
          content: typeof body?.content === 'string' ? body.content : '',
        });
        sendJson(res, 200, { entry, knowledge: core.orchestrator.knowledgeOf(runId) });
        return;
      }

      if (action === '/workflow' && method === 'POST') {
        // 把一次运行的任务图保存成模板（A-403 第 1 条）。
        // 读原始记录而不是 publicRun：publicRun 会把任务描述截到 200 字，
        // 保存下来的模板会丢掉真正的指令内容。
        const body = await readJsonBody(req);
        const run = core.store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        const raw = core.store.storage?.readRun?.(runId) || run;
        // 有设计图就用设计图：运行图是编译产物，验证/条件/文件节点在那里
        // 已经变成了普通任务的字段，存回去会丢掉整张画布的结构。
        const design = raw?.design;
        const graph = design && Array.isArray(design.tasks) && design.tasks.length
          ? design
          : raw?.graph;
        if (!graph || !Array.isArray(graph.tasks) || !graph.tasks.length) {
          throw new HttpError(400, '这次运行没有任务图，无法保存为模板', 'run_without_graph');
        }
        const result = core.workflows.create({
          name: typeof body?.name === 'string' && body.name.trim()
            ? body.name
            : `运行 ${runId} 的流程`,
          description: typeof body?.description === 'string'
            ? body.description
            : String(run.prompt || '').slice(0, 200),
          params: body?.params,
          defaults: {
            harnesses: run.harnessIds,
            // 续跑的运行标的是 resume，模板里没有这个模式，按 lead 记录。
            mode: run.mode === 'resume' ? 'lead' : run.mode,
            rounds: run.rounds,
            synthesize: run.synthesize,
            timeoutSec: run.timeoutMs ? Math.round(run.timeoutMs / 1000) : 0,
            budget: run.budget
              ? { policy: run.budget.policy, limits: run.budget.limits }
              : null,
          },
          promptTemplate: typeof body?.promptTemplate === 'string'
            ? body.promptTemplate
            : String(run.prompt || ''),
          graph: { tasks: graph.tasks },
        }, { harnessIds: knownHarnessIds() });
        if (!result.ok) throw new HttpError(400, result.error, result.code);
        sendJson(res, 201, { workflow: result.workflow });
        return;
      }

      if (action === '/resume-plan' && method === 'GET') {
        // 续跑预演：只算不跑。用户先看到「复用几个、重跑几个」再决定。
        sendJson(res, 200, { plan: await core.orchestrator.resumePlanOf(runId) });
        return;
      }

      if (action === '/artifacts' && method === 'GET') {
        const run = core.store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        // 按需登记：运行记录只保存路径，产物的大小/类型/哈希在打开面板时
        // 才算并写进索引。大小与 mtime 没变过的文件不会重复哈希。
        // skipped 要一起返回：面板必须能分清「没有产出」与「产出被移走了」。
        const indexed = await core.artifacts.indexRun(run);
        sendJson(res, 200, {
          artifacts: core.artifacts.list({ runId }),
          skipped: indexed.skipped,
        });
        return;
      }

      if (action === '/knowledge' && method === 'GET') {
        // 结构化知识（O-209）。只对「还在内存里的最近 20 次」可查：
        // 更早的运行没有这一项，返回 404 比返回一个空数组诚实——
        // 空数组会被读成「这次什么都没沉淀」。
        const knowledge = core.orchestrator.knowledgeOf(runId);
        if (!knowledge) throw new HttpError(404, '这次运行没有知识记录', 'knowledge_missing');
        sendJson(res, 200, { knowledge });
        return;
      }

      if (action === '/board' && method === 'GET') {
        const snapshot = core.board ? core.board.snapshot(runId) : null;
        if (!snapshot) throw new HttpError(404, '这次运行没有黑板记录', 'board_missing');
        sendJson(res, 200, { board: snapshot });
        return;
      }

      if (!action && method === 'GET') {
        const run = core.store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        const outputs = {};
        for (const step of run.steps) outputs[step.id] = String(step.output || '').slice(0, 6000);
        sendJson(res, 200, {
          run: publicRun(run),
          outputs,
          synthesisOutput: run.synthesis ? String(run.synthesis.output || '').slice(0, 6000) : '',
          // 排队实况是全局的，不属于某一次 run，所以单独挂一层而不是塞进 run。
          // 前端的「等待中 N」只数得到自己这次任务，看不到全局队伍有多长。
          queue: core.orchestrator.queueStats(),
        });
        return;
      }
    }

    throw new HttpError(404, '找不到该接口', 'not_found');
  }

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address();
      if (address && typeof address === 'object') boundPort = address.port;
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const url = `http://127.0.0.1:${boundPort}/#t=${token}`;

  // 触发器（A-405）在常驻服务里才启动：一次性 CLI 命令不走 startServer，
  // 也就不会在别人的终端里排上定时器。
  try {
    core.triggerManager?.start?.();
  } catch (error) {
    console.error('[icolink] 触发器没有启动：', error?.message || error);
  }

  // 审计清理（A-410）挪到常驻入口：createCore 被只读命令共用，默认不再 prune；
  // 长驻服务启动后清一次，之后靠 AuditLog.append 里的运行期节流清理。
  try {
    core.audit?.prune?.();
  } catch (error) {
    console.error('[icolink] 审计清理没有完成：', error?.message || error);
  }

  // 自动恢复（A-406）：只有设置里显式打开了 `autoResume` 才跑，且只动
  // `action === 'auto'` 的条目——需要人工确认的那些不会自己开跑。
  // 不 await：恢复要起子进程，让它和首屏探测并行，窗口先能被打开。
  if (core.config.settings.autoResume === true) {
    Promise.resolve(core.recovery?.maybeAutoRecover?.())
      .then((result) => {
        if (result && !result.skipped && result.done?.length) {
          const ok = result.done.filter((item) => item.ok).length;
          console.log(`[icolink] 自动恢复：${ok}/${result.done.length} 次运行已续跑`);
        }
      })
      .catch((error) => console.error('[icolink] 自动恢复失败：', error?.message || error));
  }

  // 先把探测跑起来再说。窗口要等前端加载完才会来问 /api/state，这段时间
  // 正好够十次 `--version` 并发跑完；等它真的问过来时缓存已经热了，
  // 首屏不必为「装没装 CLI」多等一次。
  // 结果是同一个 in-flight promise，前端那次请求不会因此多跑一遍子进程。
  core.config.listHarnessesAsync().catch(() => { /* 预热失败不影响服务；请求时还会再试 */ });

  return {
    server,
    port: boundPort,
    url,
    // 转译层的监听要跟着 HTTP 服务一起收，否则关窗后还挂着一个端口。
    async close() {
      // 定时器与文件监听跟着服务一起收：留着它们会在关窗后继续起运行。
      try {
        core.triggerManager?.stop?.();
      } catch {
        /* 停不下来也要把服务关掉 */
      }
      const closed = new Promise((resolve) => server.close(resolve));
      // keep-alive 连接不会因为 close() 自己断开：Node 20 上实测会把关闭
      // 一直挂到超时（CI 的 windows-latest · node 20 因此卡满 20 分钟）。
      // 关服务时主动收掉所有连接，再等 close 回调。
      server.closeAllConnections?.();
      await Promise.all([
        closed,
        core.bridge?.close?.() ?? Promise.resolve(),
      ]);
    },
  };
}
