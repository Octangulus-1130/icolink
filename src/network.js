/**
 * 这台应用真的会发出去的网络请求。
 *
 * 为什么把它做成一张表，而不是只写进 README：P-312 的验收标准是「文档与真实
 * 行为一致」，而「一致」只能靠一个地方说话。现在 README、设置页、以及
 * `test/network.test.js` 里的自检都读这一份——代码里新加一个 `fetch(` 却没在
 * 这里登记，测试会红。
 *
 * 用三种 kind 区分，因为它们的责任完全不同：
 * - `local`：只在本机回环上，出不了这台机器。它不是「隐私问题」。
 * - `remote`：会离开这台机器，请求**由 icolink 自己发出**。这些必须能一条条说清
 *   什么时候发、发到哪、带什么。
 * - `external`：由子进程里的 Agent CLI 发出。icolink 既不知道也不控制——
 *   把它算进自己这边，等于替别人担保。
 *
 * `module` 记的是「**谁发的**」，不是「谁接的」：回环请求是界面发出的（服务端
 * 只负责监听），所以 `local-api` 挂的是界面的几个模块，而不是 `server.js`。
 * 这一点很容易写反，写反之后 `test/network.test.js` 的反向检查会立刻发现——
 * 它要求登记的每个模块真的含有一个发请求的调用点。同一行为由多个模块发出时
 * 用数组，路径相对 `src/` 或 `public/`，子目录带 `/`（例如 `bridge/relay-forward.js`）。
 *
 * 这一条是当初写错的：README 开头曾写着「icolink 自己不发任何网络请求」。
 * 检查更新、模型清单、转译层的上游请求都由 icolink 发出，那句话是假的。
 */

/** kind 的取值集合。测试与界面都按这个集合校验，避免再冒出第四种含糊分类。 */
export const NETWORK_KINDS = ['local', 'remote', 'external'];

/**
 * 触发时机。界面要把它翻译成人话，所以这里是固定枚举而不是自由文本。
 */
export const NETWORK_TRIGGERS = [
  'always', // 应用一启动就在
  'relay-enabled', // 该 Harness 开了协议转译
  'model-picker', // 打开模型选择器
  'check-update-button', // 点「检查更新」
  'apply-update-button', // 点「更新到 x.y.z」
  'planner-call', // 规划/测试自有 OpenAI 兼容规划接口
  'any-task', // 跑任意任务时（由 CLI 发出）
];

/**
 * @typedef {object} NetworkEntry
 * @property {string} id      稳定标识，界面与文档都引用它
 * @property {'local'|'remote'|'external'} kind
 * @property {string|string[]|null} module 发请求的模块（相对 src/ 或 public/，子目录带 `/`）；`external` 为 null（不归我们发）
 * @property {string} target  目标地址（可以是占位描述）
 * @property {string|string[]} trigger 见 NETWORK_TRIGGERS；同一请求有多个入口时用数组
 * @property {{zh: string, en: string}} note 一句话说明，两种语言都写
 */

/** @type {NetworkEntry[]} */
export const NETWORK_BEHAVIOR = [
  {
    id: 'local-api',
    kind: 'local',
    // 界面拆成控制器后，请求由主入口与四个控制器分别发出；都走同一个本地服务。
    module: [
      'app.js',
      'app/controllers/artifacts.js',
      'app/controllers/audit.js',
      'app/controllers/composer.js',
      'app/controllers/run-stream.js',
      'app/controllers/draft-stream.js',
    ],
    target: '127.0.0.1:随机端口',
    trigger: 'always',
    note: {
      zh: '界面与本地服务的全部通信：状态、历史、上传、流式输出。只监听回环地址，并校验 Host 与 Origin。',
      en: 'All traffic between the UI and the local service: state, history, uploads, streaming output. Bound to loopback only, with Host and Origin checks.',
    },
  },
  {
    id: 'relay-upstream',
    kind: 'remote',
    // 正向与反向各有一个中继文件，两个都会打上游。
    module: ['bridge/relay-forward.js', 'bridge/relay-reverse.js'],
    target: '该 Harness 的接口地址',
    trigger: 'relay-enabled',
    note: {
      zh: '请求走了协议转译的 Harness（自动判定或手动强制都算）：CLI 请求先落到本机转换层，再由 icolink 转发到你填的接口地址。没有走转译就没有这条。',
      en: 'Harnesses whose requests go through the protocol relay (auto-detected or forced): the CLI talks to a loopback relay, and icolink forwards to the endpoint you configured. No relay, no request.',
    },
  },
  {
    id: 'model-list',
    kind: 'remote',
    module: 'models.js',
    target: '该 Harness 的接口地址 + /models',
    trigger: 'model-picker',
    note: {
      zh: '打开 Harness 的模型列表（或点「重新读取」）时：只有用 HTTP 网关列模型的 Harness 会向网关发一次 GET，带上它的密钥；靠 help/list 子命令列模型的 Harness 只在本机跑一次命令，不发网络请求。结果缓存 10 分钟。',
      en: 'When you open a harness’s model list (or press “Reload”): only harnesses that list models over an HTTP gateway send a GET with that harness’s key; harnesses that read models from a local help/list command run that command instead and make no network request. Results are cached for 10 minutes.',
    },
  },
  {
    id: 'planner-api',
    kind: 'remote',
    module: 'planner/api.js',
    target: '你配置的 OpenAI 兼容规划接口',
    trigger: 'planner-call',
    note: {
      zh: '使用自有 API 作为规划模型时：只在拆解复杂任务、分类复杂度或点「测试连接」时，向你在设置里填写的接口地址发一次 POST；API Key 只放在请求头里发给该地址，拒绝任何重定向，响应有大小上限与超时。不填 API 就不发。',
      en: 'When you use your own API as the planning model: a single POST to the endpoint you configured in Settings, only for planning a complex task, classifying complexity, or pressing “Test connection”. The API key is sent only in the request header to that address; redirects are refused, with response-size and timeout limits. No API configured, no request.',
    },
  },
  {
    id: 'update-check',
    kind: 'remote',
    module: 'update.js',
    target: 'api.github.com',
    trigger: ['check-update-button', 'apply-update-button'],
    note: {
      zh: '点「检查更新」时发一次；点「更新到 x.y.z」时会在下载前再确认一次最新版（不信任客户端传来的版本号）。只读 GitHub Releases，不带版本、令牌或机器信息，30 秒内重复点走缓存。',
      en: 'Sent when you press “Check for updates”; pressing “Update to x.y.z” re-checks the latest release before downloading (the client-supplied version is not trusted). Reads GitHub Releases only, with no version, token, or machine data; repeated presses within 30s use a cache.',
    },
  },
  {
    id: 'update-download',
    kind: 'remote',
    module: 'update.js',
    target: 'github.com / objects.githubusercontent.com',
    trigger: 'apply-update-button',
    note: {
      zh: '点了「更新到 x.y.z」之后才下载三件发布资产：SHA256SUMS.txt、SHA256SUMS.txt.sig 与 icolink-<版本>-update.zip（经 GitHub 的下载地址与 CDN 重定向）。先验证 Ed25519 清单签名，再核对 ZIP 的 SHA-256，最后只替换应用代码目录；任何一步失败都不会安装。',
      en: 'Only after you press “Update to x.y.z”: downloads three release assets — SHA256SUMS.txt, SHA256SUMS.txt.sig and icolink-<version>-update.zip (via GitHub download URLs and CDN redirects). It verifies the Ed25519 manifest signature, then the ZIP SHA-256, and only replaces the application code directory; any failure aborts the install.',
    },
  },
  {
    id: 'harness-cli',
    kind: 'external',
    module: null,
    target: '各 Agent CLI 自己的目标',
    trigger: 'any-task',
    note: {
      zh: '推理请求由 CLI 自己发出。icolink 不代理它的流量（转译开启时除外）、不记录它访问了哪里，也无法替你保证它的行为。',
      en: 'Inference requests are made by the CLI itself. icolink does not proxy its traffic (except through an enabled relay), does not record where it goes, and cannot vouch for it.',
    },
  },
];

/** 按 id 取一条。找不到返回 null，调用方不必自己写 find。 */
export function networkEntry(id) {
  return NETWORK_BEHAVIOR.find((entry) => entry.id === id) || null;
}

/** 统一取触发时机：单值也当数组处理，界面不用自己判断类型。 */
export function triggerList(entry) {
  const value = entry?.trigger;
  if (Array.isArray(value)) return value.filter((item) => NETWORK_TRIGGERS.includes(item));
  return value ? [value] : [];
}

/** 会离开这台机器、且由我们自己发出的条目。文档与界面都只需要这一类「要交代的」。 */
export function remoteEntries() {
  return NETWORK_BEHAVIOR.filter((entry) => entry.kind === 'remote');
}
