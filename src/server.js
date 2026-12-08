import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { MODES, clearDetectCache, loginSpec } from './registry.js';
import { listModels } from './models.js';
import { HIGH_PRIVILEGE_ENV } from './runner.js';
import {
  HttpError,
  SECURITY_HEADERS,
  authorizeCwd,
  hostAllowed,
  originAllowed,
} from './security.js';
import { MAX_UPLOAD_BYTES, handleUpload } from './uploads.js';
import { publicRun } from './store.js';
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
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml; charset=utf-8']],
]);

export function generateToken() {
  return randomBytes(24).toString('base64url');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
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
 * 启动本地服务。
 * 绑定 127.0.0.1，端口默认由系统分配；令牌只在主进程内交给窗口，
 * 通过 URL fragment 传递，既不打印也不落盘。
 */
export async function startServer({ core, token, port = 0, host = '127.0.0.1', runtime = null }) {
  let boundPort = port;
  const rateBuckets = new Map();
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
        // 高权限变量清单由 runner 唯一维护，界面拿这份去标红，不各自抄一份。
        highPrivilegeEnv: [...HIGH_PRIVILEGE_ENV],
        runs: core.store.list(40),
        defaults: { cwd: settings.workspaceRoots[0] },
        // 转译层是不是真的在听。它起不来时界面要能看出来，
        // 否则用户只会看到「开关开着，CLI 还是走原来的地址」。
        bridge: { running: Boolean(core.bridge?.running) },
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
      const settings = core.config.updateSettings(body);
      sendJson(res, 200, { settings });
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
      const result = await core.config.selfCheckHarness(selfCheckMatch[1], {
        execute: core.orchestrator.execute,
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

    const artifactMatch = /^\/api\/artifacts\/(art_[a-f0-9]{16})(\/preview)?$/.exec(pathname);
    if (artifactMatch && method === 'GET') {
      const artifactId = artifactMatch[1];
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
      const run = await core.orchestrator.start({
        prompt: body.prompt,
        harnessIds: body.harnessIds,
        mode: body.mode,
        cwd: body.cwd,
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
      });
      console.log(`[icolink] 新运行 ${run.id} · ${run.mode} · ${Array.isArray(body.harnessIds) ? body.harnessIds.length : 0} 个 Harness · 指令 ${String(run.prompt || '').length} 字`);
      sendJson(res, 201, { run: publicRun(run) });
      return;
    }

    // 分支（P-303）：改指令 / 执行者 / 模式 / 轮数，另起一支；原运行只读。
    const branchMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/branch$/.exec(pathname);
    if (branchMatch && method === 'POST') {
      const body = await readJsonBody(req);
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
      const run = await core.orchestrator.retryTask(retryMatch[1], retryMatch[2], {
        note: typeof body?.note === 'string' ? body.note : '',
        harnessId: typeof body?.harnessId === 'string' ? body.harnessId : '',
      });
      sendJson(res, 201, { run: publicRun(run) });
      return;
    }

    const runMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})(\/stream|\/cancel|\/board|\/budget|\/knowledge|\/resume-plan|\/artifacts)?$/.exec(pathname);
    if (runMatch) {
      const runId = runMatch[1];
      const action = runMatch[2] || '';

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

      if (action === '/resume-plan' && method === 'GET') {
        // 续跑预演：只算不跑。用户先看到「复用几个、重跑几个」再决定。
        sendJson(res, 200, { plan: core.orchestrator.resumePlanOf(runId) });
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
      await Promise.all([
        new Promise((resolve) => server.close(resolve)),
        core.bridge?.close?.() ?? Promise.resolve(),
      ]);
    },
  };
}
