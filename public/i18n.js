/* icolink · 界面文案
 *
 * 中文原文直接当键：调用处读起来还是中文，切换语言只是多一层查表。
 * 带变量的句子用 {name} 这种占位符，值由调用方传入，缺参数时原样保留。
 * 只有界面文案在这里；Harness 的真实输出、用户输入的指令都不经过 t()。
 */

const EN = {
  /* ── 品牌与外壳 ─────────────────────────────────────── */
  '多 Harness 协作台': 'Multi-harness workspace',
  'icolink · 协作台': 'icolink',
  '侧边栏': 'Sidebar',
  '折叠侧边栏': 'Collapse sidebar',
  '展开侧边栏': 'Expand sidebar',
  '协作模式': 'Mode',
  '重新探测 Harness': 'Detect harnesses again',
  '重新探测': 'Detect again',
  '添加自定义 Harness': 'Add a custom harness',
  '最近': 'Recent',
  '本地连接': 'Local',
  '本地服务已连接': 'Local service connected',
  '本地服务已断开': 'Local service disconnected',
  '设置': 'Settings',
  '关闭设置': 'Close settings',
  '自动（按协议判断）': 'Auto (by protocol)',
  '强制开启': 'Force on',
  '强制关闭': 'Force off',
  '已强制开启。': 'Forced on.',
  '已强制关闭。': 'Forced off.',
  '自动开启：provider 发 Anthropic，端点只收 OpenAI。': 'Auto on: the provider speaks Anthropic, the endpoint only accepts OpenAI.',
  '自动关闭：两边协议一致。': 'Auto off: both sides use the same protocol.',
  '自动开启：provider 发 OpenAI，端点只收 Anthropic（反向转译）。': 'Auto on: the provider speaks OpenAI while the endpoint only accepts Anthropic (reverse translation).',
  '判断不出端点协议，默认关闭；确有必要再手动开启。': 'The endpoint protocol is unclear, so it stays off; turn it on manually only if you are sure.',
  '先填接口地址，才能判断要不要转译。': 'Fill in an endpoint first; only then can the protocol be compared.',
  '当前 provider 是 OpenAI 格式，通常不需要转译；切回内置 provider 才可能需要。': 'The selected provider already speaks OpenAI, so translation is usually unnecessary; it may matter if you switch back to the built-in provider.',
  '会写进它当前使用的 provider；换 provider 也照样生效。': 'Written into the provider it currently uses; still applies if you switch providers.',
  '通过环境变量 {name} 传给 CLI。': 'Passed to the CLI through the {name} environment variable.',
  '这个 Harness 优先使用它自己的凭据库。这里的密钥会作为环境变量传入，但如果改了不生效，请改它的凭据库。': 'This harness prefers its own credential store. The key here is passed as an environment variable; if a change has no effect, update that store instead.',
  '产出': 'Outputs',
  '续跑': 'Resume',
  '分支': 'Branch',
  '质量': 'Quality',
  '质量检查': 'Quality check',
  '这次运行的产出': 'Files from this run',
  '{n} 个文件': '{n} files',
  '这次运行没有记录到文件产出。': 'This run recorded no files.',
  '任务 {id}': 'Task {id}',
  '共享': 'Shared',
  '续跑这次运行': 'Resume this run',
  '开始续跑': 'Start resume',
  '这次运行无法续跑': 'This run cannot be resumed',
  '已开始续跑': 'Resume started',
  '已完成的任务不会重跑，成果以文件引用注入下游；原运行保持只读。': 'Finished tasks are not rerun; their files are passed downstream by reference. The original run stays read-only.',
  '续跑自 {id}': 'Resumed from {id}',
  '分支自 {id}': 'Branched from {id}',
  '从这次运行分出一支': 'Branch from this run',
  '可以改指令或协作模式；原运行保持只读，成果与它分开。': 'Change the prompt or mode. The original run stays read-only and keeps its own outputs.',
  '新指令': 'New prompt',
  '沿用原模式': 'Same mode',
  '创建分支': 'Create branch',
  '已创建分支': 'Branch created',
  '创建分支失败': 'Could not create the branch',
  /* ── 产物预览（P-306） ───────────────────────────────── */
  '附件内容': 'Attachment contents',
  '正在读取…': 'Reading…',
  '读不出这个产物': 'Cannot read this artifact',
  '类型': 'Type',
  '大小': 'Size',
  '归属': 'Role',
  '任务': 'Task',
  '执行者': 'Harness',
  '解析状态': 'Extraction',
  '文件过大，未计算': 'Too large; not hashed',
  '重复文件': 'Duplicate',
  '与另一条产物的内容相同': 'Same content as another artifact',
  '路径': 'Path',
  '输入材料': 'Input',
  '任务产出': 'Task output',
  '最终交付': 'Final deliverable',
  '文件已不在': 'File is gone',
  '第 {from}–{to} 字，共 {total} 字': 'Characters {from}–{to} of {total}',
  '第 {from}–{to} 字 · 文件较大，只读了前 {size}': 'Characters {from}–{to} · large file, only the first {size} was read',
  '上一段': 'Previous',
  '下一段': 'Next',
  '类型：{type}': 'Type: {type}',
  '下面是抽取出的正文；原件仍在磁盘上，Harness 读的是原件。': 'This is the extracted text. The original stays on disk, and that is what the harness reads.',
  /* 附件解析状态（P-305）：每一种都要能解释「为什么读不出内容」。 */
  '未提取': 'Not extracted',
  '未抽出正文': 'No extractable text',
  '解析超时': 'Extraction timed out',
  '解析失败': 'Extraction failed',
  '解析排队已满': 'Extraction queue is full',
  '超过解析上限': 'Over the extraction limit',
  '超出本批解析预算': 'Batch extraction budget used up',
  '正文副本未写成': 'Text copy not written',
  '解析已取消': 'Extraction cancelled',
  '这类文件不做文本抽取（图片、压缩包或未知二进制）。': 'No text extraction for this kind (image, archive, or unknown binary).',
  '解析跑完了，但没有可信正文（可能是扫描件或编码字体）。': 'Parsing finished but produced no trustworthy text (likely a scan or a CID-encoded font).',
  '解析超时，正文没有抽出来。': 'Extraction timed out; no text was produced.',
  '解析线程崩溃，正文没有抽出来。': 'The extraction worker crashed; no text was produced.',
  '文件超过单份解析上限，没有抽取。': 'The file exceeds the per-document extraction limit.',
  '这一批附件的解析预算已用完。': 'The extraction budget for this batch is used up.',
  '解析队列已满，稍后重新上传可以再试。': 'The extraction queue is full; upload again later to retry.',
  '正文抽出来了，但副本没有写成。': 'Text was extracted but the copy could not be written.',
  '解析被取消。': 'Extraction was cancelled.',
  '可读副本已不存在；原件是二进制，无法按文本预览。': 'The readable copy is gone; the original is binary and cannot be previewed as text.',
  '这是二进制文件，无法按文本预览。': 'This is a binary file and cannot be previewed as text.',
  '产物元数据保留': 'Keep artifact metadata',
  '单位是天；0 表示永久保留。只清理索引，不会删除工作区里的文件。': 'In days; 0 keeps it forever. Only the index is pruned; files in the workspace are never deleted.',
  '关闭': 'Close',
  '关闭黑板': 'Close board',
  '最小化': 'Minimize',
  '最大化': 'Maximize',
  '还原': 'Restore',

  /* ── 顶栏与舞台 ─────────────────────────────────────── */
  '新会话': 'New session',
  '选择 Harness，写下一条指令。': 'Pick harnesses, then write an instruction.',
  '未选择': 'None selected',
  '已选 {n}': '{n} selected',
  '黑板': 'Board',
  '停止': 'Stop',
  '新建会话': 'New session',
  '各 Harness 的实时输出': 'Live output from each harness',
  '汇总': 'Summary',
  '复制': 'Copy',
  '复制全文': 'Copy all',
  '已复制': 'Copied',
  '复制失败': 'Copy failed',
  '完成': 'Done',
  '指令': 'Instruction',
  '描述任务。': 'Describe the task.',
  '汇总者': 'Summarizer',
  '自动': 'Auto',
  '选择工作目录': 'Choose working directory',
  '选择目录': 'Choose folder',
  '结束后汇总': 'Summarize at the end',
  '默认勾选「结束后汇总」': 'Enable summarize by default',
  '完全访问': 'Full access',
  '允许 Harness 在工作区之外读写；等于把本机文件权限交给模型': 'Let harnesses read and write outside the workspace — this hands your local file permissions to the model',
  '已开启完全访问：Harness 可以读写工作区之外的文件。': 'Full access on: harnesses can read and write outside the workspace.',
  '已关闭完全访问：Harness 只能在工作区内改动。': 'Full access off: harnesses are limited to the workspace again.',
  '新会话默认': 'New sessions',
  '轮数': 'Rounds',
  '默认单步超时（秒）': 'Default step timeout (s)',
  '发送': 'Send',
  '发送中…': 'Sending…',
  '运行中': 'Running',

  /* ── Harness 列表 ───────────────────────────────────── */
  '未安装 · 找不到命令': 'Not installed · command not found',
  '默认模型': 'Default model',
  // 这行小字挤在模型名后面，英文状态词必须短，否则在侧栏里会被省略号截掉。
  '{model} · 自检失败': '{model} · check failed',
  '{model} · 缺凭据': '{model} · no key',
  '{model} · 待登录': '{model} · sign in',
  '自定义': 'Custom',
  '实验': 'Experimental',
  '让 {name} 参与协作': 'Include {name} in the run',
  '{name}（未安装）': '{name} (not installed)',
  '一次最多协调 {n} 个 Harness。': 'Up to {n} harnesses per run.',
  '{name} · 打开配置': '{name} · open settings',
  '{name} · {version} · 打开配置': '{name} · {version} · open settings',
  '没有检测到已安装的 Harness': 'No installed harness found',
  '先安装一个 CLI，或点右上角的 + 添加自定义 Harness。':
    'Install a CLI first, or use + to add a custom harness.',
  '本机没有可用的 Harness。': 'No usable harness on this machine.',
  // 数量放在冒号后面，绕开「1 missing credentials」这种单复数错。
  '{n} 个缺凭据': 'Missing credentials: {n}',
  '{n} 个待登录': '{n} awaiting sign-in',
  '{n} 个自检失败': '{n} failed self-check',
  '只显示本机已安装的 Harness；点名字可以配置它。':
    'Only installed harnesses are listed; click a name to configure it.',
  '另有 {n} 个未安装 · 显示': '{n} more not installed · show',
  '收起未安装的 {n} 个': 'Hide {n} not installed',
  '还没有会话': 'No sessions yet',
  '（无指令）': '(no instruction)',
  '（还没有输出）': '(no output yet)',
  '{n} 个参与者': 'Participants: {n}',
  '{n} 个参与者 · {live}': 'Participants: {n} · {live}',

  /* ── 运行状态 ───────────────────────────────────────── */
  '准备中': 'Preparing',
  '进行中': 'Running',
  '已完成': 'Done',
  '部分完成': 'Partly done',
  '失败': 'Failed',
  '已停止': 'Stopped',
  '排队': 'Queued',
  '输出中': 'Streaming',
  '无输出': 'No output',
  '待启动': 'Pending',
  '已排队': 'Queued',
  '正在重试': 'Retrying',
  '重试中': 'Retrying',
  '超时': 'Timed out',
  '超时后被终止，没有留下完整输出。': 'Timed out and killed before it could finish writing.',
  '等同一 Harness 收工': 'waiting for the same harness',
  '（该 Harness {n} 个排队）': ' ({n} in this harness queue)',
  '等全局并发槽': 'waiting for a global slot',
  '已完成 {n}': 'Done {n}',
  '执行中 {n}': 'Running {n}',
  '等待中 {n}': 'Waiting {n}',
  '第 {n}/{total} 轮': 'round {n}/{total}',
  '换 {name} 重试': 'retrying with {name}',
  '全局 {active}/{limit} 运行': 'running {active}/{limit}',
  '全局 {n} 排队': '{n} queued',
  '{time}更新': 'updated {time}',
  '主管': 'Lead',
  '执行': 'Worker',
  '参与': 'Member',
  '含子代理': 'subagents',
  '第 {n} 轮': 'round {n}',
  '正在计时': 'timing…',
  '等待启动…': 'Waiting to start…',
  '正在启动…': 'Starting…',
  '这个 Harness 没有返回内容。': 'This harness returned nothing.',
  '没有拿到输出。': 'No output was captured.',
  '已停止。': 'Stopped.',
  '正在整理…': 'Summarizing…',
  '没有可汇总的产出。': 'Nothing to summarize.',
  '第 {n} 次尝试': 'attempt {n}',
  '这一轮的现场没接上，它可能还在跑：先停止它，或者稍等再看。':
    'Could not restore this run. It may still be running: stop it first, or check back shortly.',
  '未知错误': 'Unknown error',
  '…（界面只保留前 40 万字符，完整输出见会话文件）':
    '… (the view keeps the first 400k characters; see the session file for the rest)',
  '…（重载前的输出只带回了前 {n} 字符，前面的部分在会话文件里）':
    '… (only the first {n} characters came back after the reload; the rest is in the session file)',
  '…（这里只带回前 {n} 字符，完整内容在会话文件里）':
    '… (only the first {n} characters came back here; the full text is in the session file)',
  '不到 1 秒': 'under 1s',
  '{n} 秒': '{n}s',
  '{m} 分 {s} 秒': '{m}m {s}s',
  '{h} 时 {m} 分': '{h}h {m}m',
  '刚刚': 'just now',
  '{n} 分钟前': '{n} min ago',
  '{n} 小时前': '{n} h ago',

  /* ── 指令台提示 ─────────────────────────────────────── */
  // 模式怎么跑改由窗口中央那段大字描述承担，这里只留「挡住你的事」。
  '先在左侧勾选参与协作的 Harness。': 'Select at least one harness on the left.',
  '选中的 {n} 个都还没就绪，先补齐 {key}。':
    'None of the {n} selected harnesses is ready. Set {key} first.',
  '{names} 尚未就绪，这一轮可能拿不到结果。':
    '{names} not ready — this run may come back empty.',
  '先勾选至少一个 Harness。': 'Select at least one harness first.',
  // 运行时允许翻历史，所以这条不再是「不许翻」，而是解释「为什么发不出去」。
  // 不提颜色也不提位置：侧栏收起时列表是隐藏的，指路会指到一个看不见的东西。
  '另一个会话还在运行：可以先停止它，或者在最近记录里点回那一条。':
    'Another session is still running. Stop it first, or pick it from Recent to go back.',
  '实时连接中断，改为定时刷新。': 'Live connection lost, falling back to polling.',
  '本次协作{status}{note}': 'This run {status}{note}',
  '：{note}': ': {note}',
  '已重新探测本机 Harness。': 'Harnesses re-detected.',

  /* ── 共享黑板 ───────────────────────────────────────── */
  '共享黑板': 'Shared board',
  '尚未开始': 'Not started',
  '已取消': 'Cancelled',
  '正在同步': 'Syncing',
  '已归档': 'Archived',
  '还没有参与者登记。': 'No participants registered yet.',
  '这次运行还没有黑板记录。': 'This run has no board yet.',

  /* ── 设置 ───────────────────────────────────────────── */
  '通用': 'General',
  '界面语言': 'Interface language',
  '简体中文': '简体中文',
  // 语言名不翻译：英文界面下它也得写成 English，否则用户不知道该选哪个。
  'English': 'English',
  '主题': 'Theme',
  '跟随系统': 'System',
  '浅色': 'Light',
  '深色': 'Dark',
  '最近记录条数': 'Recent sessions shown',
  '历史保留条数': 'History retained',
  '「最近记录条数」只决定侧栏显示几条；「历史保留条数」才是磁盘上真正留下多少条运行记录——调大之后统计能看到更早的运行，调小会立即删除超出部分且不可撤销。':
    '“Recent sessions shown” only controls the sidebar; “History retained” is how many runs actually stay on disk — raise it so stats can see older runs; lowering it deletes the excess immediately and cannot be undone.',
  '历史保留条数调小，已删除 {count} 条旧记录':
    'Retention lowered; {count} old run(s) were deleted.',
  '运行时': 'Runtime',
  '同时运行上限': 'Parallel limit',
  '同一 Harness 并发上限': 'Per-harness concurrency',
  '同一个 CLI 同时最多跑几个任务，默认 1。多数 CLI 共用一份登录态和会话目录，同时开多个会互相干扰；不同 Harness 之间仍可并行。':
    'How many tasks one CLI may run at once. Default 1: most CLIs share a single login and session directory, so parallel runs interfere. Different harnesses still run in parallel.',
  '单步超时（秒）': 'Step timeout (s)',
  '透传环境变量': 'Extra environment variables',
  '子进程默认只继承 PATH、临时目录、代理等系统变量。需要额外读取的变量名用逗号分隔填在这里；不要把密钥写进来。':
    'Child processes inherit only system variables such as PATH, temp folders and proxies. Add any extra variable names here, separated by commas; never put secrets here.',
  '允许为单次任务开启': 'Allow per-task opt-in',
  '打开后，输入区才会出现「本次完全访问」开关；每次任务仍要单独勾选并确认。关掉它，进行中的运行不受影响，新的运行一律只能用工作区。':
    'Turn this on to show the “Full access for this task” switch in the composer. Every task still needs its own tick and confirmation. Turning it off leaves running tasks alone; new runs can only use the workspace.',
  '旧版全局透传已停用': 'Legacy global passthrough is off',
  '这些变量已不再自动下发：{names}': 'These variables are no longer passed automatically: {names}',
  '这些变量以前会交给所有 Harness。现在每个 Harness 各自授权；在对应 Harness 的「高级选项」里重新添加后才会生效。':
    'They used to be given to every harness. Each harness now grants its own; add them again under that harness’s Advanced options to make them take effect.',
  '清除这条记录': 'Clear this record',
  '已清除旧版透传记录。': 'Legacy passthrough record cleared.',
  '本次完全访问': 'Full access for this task',
  '只对本次任务生效：允许 Harness 在工作区之外读写；发送前会再确认一次':
    'Applies to this task only: lets harnesses read and write outside the workspace. You will be asked to confirm again before sending.',
  '本次任务将以完全访问运行：Harness 可以读写工作区之外的任何文件，等于把这台机器的文件权限交给模型。确定继续？':
    'This task will run with full access: harnesses may read and write any file outside the workspace, effectively handing this machine’s file permissions to the model. Continue?',
  '默认走标准输入：指令不进命令行，同机其他用户看不到，也不用担心引号或换行。只有这个 CLI 明确不读 stdin 时才选命令行参数。':
    'Standard input is the default: the instruction never enters the command line, other local users cannot see it, and quotes or newlines are not a concern. Choose command argument only when this CLI does not read stdin.',
  '命令行参数模式下，指令会出现在进程列表里，同机其他用户可能看到；特殊字符也更容易被 CLI 误解析。':
    'With command arguments the instruction shows up in the process list, where other local users may see it; special characters are also more likely to be misparsed by the CLI.',
  '透传环境变量（每行一个）': 'Extra environment variables (one per line)',
  '只影响这一个 Harness。系统白名单（PATH、临时目录、代理、语言）之外，这里点名的变量才会交给它。':
    'Affects this harness only. Beyond the system allowlist (PATH, temp folders, proxies, locale), only the names listed here are passed to it.',
  '禁止继承的环境变量（每行一个）': 'Blocked environment variables (one per line)',
  '优先级高于系统白名单与上面的透传清单。例如这个 CLI 必须直连时，把 HTTP_PROXY 填在这里。':
    'Takes precedence over the system allowlist and the list above. For example, put HTTP_PROXY here when this CLI must connect directly.',
  '{names} 属于高权限变量：交给 Harness 等于让它以你的身份使用 SSH 密钥。确认这个 CLI 确实需要再保存。':
    '{names} are high-privilege variables: passing them lets the harness use your SSH keys as you. Save only if this CLI genuinely needs them.',
  /* ── 任务预算（O-210） ──────────────────────────────── */
  '任务预算': 'Task budget',
  '留空表示不限。超限后按下面的策略处置；Token 与费用拿不到真实用量时会显示「未知」，不会估一个数字。':
    'Leave a field empty for no limit. The policy below decides what happens when a limit is hit. When real token and cost usage is unavailable it is shown as “unknown”; icolink does not estimate a number.',
  '总时长（秒）': 'Total duration (s)',
  '最大协作轮数': 'Max rounds',
  '最大 Agent 数': 'Max agents',
  '输出总量（千字）': 'Max output (k chars)',
  '并发任务上限': 'Max concurrent tasks',
  '超限策略': 'When a limit is hit',
  '停下来等授权': 'Stop and ask for approval',
  '不再开新任务，用已有产出收尾': 'Start no new tasks; finish with what exists',

  '保存设置': 'Save settings',

  /* ── 网络行为（P-312） ──────────────────────────────── */
  '网络行为': 'Network behavior',
  'icolink 只在本机回环上和界面对话。会主动发出去的请求只有下面几条，逐条写明发到哪、什么时候发；这份清单与代码里的请求调用点由测试逐条核对。':
    'icolink only talks to the UI over loopback. The requests it does send are listed below, each with its destination and trigger; a test keeps this list in step with the actual call sites.',
  '推理请求由各 Agent CLI 自己发出，icolink 既不代理也不记录它的去向（开了「协议转译」时除外，那一层会经过本机）。':
    'Inference requests are made by each agent CLI itself. icolink neither proxies nor records them (except through an enabled protocol relay, which passes through this machine).',

  /* ── 关于与更新 ─────────────────────────────────────── */
  '关于': 'About',
  '未知版本': 'Unknown version',
  '检查更新': 'Check for updates',
  '更新到 {version}': 'Update to {version}',
  '正在检查更新…': 'Checking for updates…',
  '当前已是最新版本（{version}）。': 'You are on the latest version ({version}).',
  '发现新版本 {version}（当前 {current}）。确认后会下载并自动重启。':
    'Version {version} is available (you have {current}). It will download and restart after you confirm.',
  '正在下载并应用更新，完成后会自动重启…': 'Downloading and applying the update; icolink will restart when it finishes…',
  '已更新到 {version}，正在重启…': 'Updated to {version}; restarting…',
  '更新完成，正在重启 icolink。': 'Update complete. Restarting icolink.',

  /* ── Harness 详情 ───────────────────────────────────── */
  '当前状态': 'Status',
  '登录与凭据': 'Sign-in & credentials',
  '启动配置': 'Launch settings',
  '启动命令': 'Launch command',
  '参数模板，一行一个；{prompt} 会被替换成指令':
    'Arguments, one per line; {prompt} is replaced by the instruction',
  '指令传入方式': 'Instruction delivery',
  '命令行参数': 'Command argument',
  '标准输入': 'Standard input',
  '模型名': 'Model name',
  '附件': 'Attach',
  '文件夹': 'Folder',
  '上传文件或文件夹': 'Attach files or a folder',
  '选择文件': 'Choose files',
  '选择文件夹': 'Choose a folder',
  '移除附件': 'Remove attachment',
  '已转文本': 'text copy',
  '已抽出纯文本：{path}': 'Plain text extracted at {path}',
  '上传失败（{status}）': 'Upload failed ({status})',
  '正在上传 {n} 个文件…': 'Uploading {n} files…',
  '正在上传 {name}…': 'Uploading {name}…',
  '有 {n} 个文件超出数量上限，没有上传。': '{n} files exceeded the count limit and were not uploaded.',
  '模型': 'Model',
  '模型与接口': 'Model and endpoint',
  '高级选项': 'Advanced',
  '自定义模型名…': 'Custom model name…',
  '{model}（当前值）': '{model} (current)',
  '{model}（当前值，不在清单里）': '{model} (current, not in the list)',
  '调用超时': 'the call timed out',
  '命令输出里没有模型清单': 'the command printed no model list',
  '连不上这个接口地址': 'the endpoint is unreachable',
  '接口返回的不是模型清单': 'the endpoint did not return a model list',
  '清单是空的': 'the list is empty',
  '未知原因': 'unknown reason',
  '重新读取': 'Reload',
  '默认（由 CLI 决定）': 'Default (chosen by the CLI)',
  '当前模型': 'Model in use',
  '由 Harness 自己决定': 'Chosen by the harness',
  '未指定': 'Not set',
  '这个 Harness 不支持设置模型名': 'This harness does not support setting a model name',
  '接口地址': 'API base URL',
  '接口地址必须以 http:// 或 https:// 开头': 'The base URL must start with http:// or https://',
  '接口地址格式不正确，请重新填写': 'That base URL is not valid; please check it',
  '接口地址不能带用户名或密码': 'The base URL must not contain a username or password',
  '这个 Harness 没有可用的接口地址开关': 'This harness has no base URL switch',
  '协议转译': 'Protocol relay',
  '转成 OpenAI 格式': 'Convert to OpenAI format',
  '这个 Harness 用不上协议转译': 'This harness cannot use the protocol relay',
  '先填接口地址：转译层要知道往哪里转发': 'Fill in the base URL first: the relay needs a destination',
  '恢复默认': 'Restore defaults',
  '移除': 'Remove',
  '重新检测': 'Detect again',
  '运行自检': 'Run self-check',
  '能力自检': 'Capabilities',
  '已确认': 'Verified',
  '声明支持': 'Declared',
  '声明不支持': 'Declared unsupported',
  '未验证': 'Unverified',
  '本机确认 {ok}/{total} 项': '{ok}/{total} verified on this machine',
  '尚未检测：以下为预设声明，{n} 项未知': 'Not probed yet: preset declarations only, {n} unknown',
  'CLI 版本已变化，建议重新检测': 'CLI version changed, probe again',
  '{time}检测': 'checked {time}',
  '正在读取帮助信息…': 'Reading --help…',
  '能力检测失败：{reason}': 'Capability probe failed: {reason}',
  '标准输入接收指令': 'Reads prompt from stdin',
  '流式输出': 'Streaming output',
  '结构化结果': 'Structured output',
  '非交互下调工具': 'Tools in non-interactive mode',
  '权限档位可切换': 'Switchable permission modes',
  '会话可恢复': 'Resumable sessions',
  '可追加授权目录': 'Extra writable directories',
  '可挂 MCP': 'MCP support',
  '可按任务选模型': 'Per-run model selection',
  '保存': 'Save',
  '入口脚本': 'Entry script',
  '实际命令': 'Resolved command',
  '安装位置': 'Install location',
  '说明': 'Note',
  '状态': 'State',
  '版本': 'Version',
  '未安装': 'Not installed',
  '自检失败': 'Self-check failed',
  '可用': 'Usable',
  '未检测到': 'Not detected',
  '内置预设': 'Built-in preset',
  '（读不到模型清单：{reason}）': '(Could not read the model list: {reason})',
  '（读不到模型清单）': '(Could not read the model list)',
  '模型由它自己的设置决定': 'Chosen in its own settings',
  '转译层没有启动，请求直接发出。': 'The relay is not running; requests go out directly.',
  '选中的 {n} 个都还没登录，先在详情页完成登录。':
    'All {n} selected harnesses are signed out; sign in from their detail pages.',
  '选中的 {n} 个都还没就绪，先补齐各自的凭据。':
    'All {n} selected harnesses are missing credentials; fill in each one.',
  '选中的 {n} 个都还没就绪，先在详情页完成配置。':
    'All {n} selected harnesses are not ready; finish their setup on the detail pages.',
  '这个 Harness 没有声明需要的密钥名。': 'This harness declares no credential names.',
  '供 {name} 使用': 'Used by {name}',
  '已配置': 'Set',
  '未配置': 'Not set',
  '已保存，留空则不修改': 'Saved; leave blank to keep it',
  '粘贴密钥后点右侧保存': 'Paste the key, then save',
  '更新': 'Update',
  '清除': 'Clear',
  '先粘贴密钥再保存。': 'Paste a key before saving.',
  '保存中…': 'Saving…',
  '{key} 已保存': '{key} saved',
  '{key} 已清除': '{key} cleared',
  '已检测到本地登录记录': 'Local sign-in record found',
  '未检测到登录记录，可能需要先登录一次':
    'No sign-in record found; you may need to sign in once',
  '打开登录终端': 'Open sign-in terminal',
  '先让 icolink 检测到这个 Harness 的安装位置':
    'Let icolink locate this harness first',
  '正在打开…': 'Opening…',
  '已打开登录终端。完成授权后回来点「重新检测」。':
    'Sign-in terminal opened. Finish authorizing, then click Detect again.',
  '启动命令不能为空。': 'The launch command cannot be empty.',
  '参数里不能带双引号；要传空参数就单独写一行 "" 。问题行：{line}':
    'Arguments cannot contain double quotes; use a line with "" for an empty argument. Problem line: {line}',
  '已保存。': 'Saved.',
  '已重新检测。': 'Re-detected.',
  '已恢复预设的命令与参数。': 'Preset command and arguments restored.',
  '已移除「{name}」': 'Removed {name}',
  '移除后无法恢复，确定要移除「{name}」吗？': 'This cannot be undone. Remove {name}?',

  /* ── 添加自定义 Harness ─────────────────────────────── */
  'D:\\tools\\agent.exe 或 agent': 'D:\\tools\\agent.exe or agent',
  '名称': 'Name',
  '例如 My Agent': 'e.g. My Agent',
  '参数模板，用空格分隔；{prompt} 会被替换成指令':
    'Arguments separated by spaces; {prompt} is replaced by the instruction',
  '取消': 'Cancel',
  '添加': 'Add',
  '名称和启动命令都要填。': 'Name and launch command are both required.',
  '已添加「{name}」': 'Added {name}',

  /* ── 工作空间 ───────────────────────────────────────── */
  '工作空间': 'Workspace',
  '本次工作目录': 'Working directory',
  '允许目录里的任意一个': 'Any allowed folder',
  '允许的工作目录，每行一个': 'Allowed folders, one per line',
  '{n} 个目录不存在，已忽略。': 'Folders not found (ignored): {n}.',
  '这个工作目录不在允许范围内，已改用白名单里的第一项。':
    'That folder is not allowed; using the first allowed one instead.',

  /* ── 启动与错误 ─────────────────────────────────────── */
  '启动信息缺失': 'Launch info missing',
  '关掉这个窗口，重新打开 icolink 就行。': 'Close this window and reopen icolink.',
  '正在连接本地服务': 'Connecting to the local service',
  '读取 Harness 列表…': 'Reading harnesses…',
  '连不上本地服务': 'Cannot reach the local service',
  '关掉窗口重新打开 icolink 试试。': 'Close the window and reopen icolink.',
  '连不上本地服务，进程可能已经退出了':
    'Cannot reach the local service; the process may have exited',
  '令牌已失效': 'Token expired',
  '关掉窗口重新打开 icolink。': 'Close the window and reopen icolink.',
  '请求失败（{status}）': 'Request failed ({status})',

  /* ── 后端提供的模式与预设说明 ───────────────────────── */
  '广播': 'Broadcast',
  '圆桌': 'Roundtable',
  '接力': 'Relay',
  '同一指令同时发给所有 Harness，各自独立作答。':
    'One instruction to every harness, each answering independently.',
  '多轮互评：每轮逐点回应别人上一轮的发言，全员给出 [共识] 就提前结束。':
    'Multi-round review: each round responds to the previous one; stops early when all agree.',
  '按列表顺序传递，后一位看到前一位的产出并继续推进。':
    'Pass down the list; each harness sees the previous output and continues.',
  '由主管拆解任务并派活，其余 Harness 执行，最后统一汇总。':
    'A lead splits the work, the rest execute, and the lead summarizes.',
  '同一指令同时发给所有 Harness。': 'One instruction to every harness.',
  'Anthropic Claude Code 打印模式': 'Anthropic Claude Code print mode',
  'OpenAI Codex CLI 非交互执行': 'OpenAI Codex CLI non-interactive run',
  'Gemini CLI 单次提问': 'Gemini CLI single prompt',
  'Cursor 命令行 Agent': 'Cursor command-line agent',
  'Qwen Code CLI': 'Qwen Code CLI',
  '本地模型，需要先 ollama pull': 'Local model; run ollama pull first',
  'Aider 单条消息模式，可能在仓库里留下改动':
    'Aider single-message mode; may leave changes in the repo',
  'GitHub Copilot 命令行（实验性）': 'GitHub Copilot CLI (experimental)',
  'WorkBuddy 自带的 codebuddy CLI，非交互打印模式':
    'WorkBuddy built-in codebuddy CLI, non-interactive print mode',
  'DeepSeek Harness 的 headless 单轮模式': 'DeepSeek Harness headless single turn',
  '自定义 Harness': 'Custom harness',
  '在终端里运行 claude，按提示用 Anthropic 账号完成授权。':
    'Run claude in a terminal and authorize with your Anthropic account.',
  '运行 codex login，用 ChatGPT 账号完成授权。':
    'Run codex login and authorize with your ChatGPT account.',
  '运行 gemini，按提示用 Google 账号登录；也支持 GEMINI_API_KEY。':
    'Run gemini and sign in with Google; GEMINI_API_KEY also works.',
  '运行 cursor-agent login，按提示在浏览器里完成授权。':
    'Run cursor-agent login and authorize in the browser.',
  '运行 qwen，按提示用 Qwen 账号登录。':
    'Run qwen and sign in with your Qwen account.',
  '在终端里运行一次 codebuddy 并完成账号登录，之后即可非交互调用。':
    'Run codebuddy once in a terminal and sign in; non-interactive calls work afterwards.',
  '需要 DeepSeek API Key 才能发起模型调用': 'A DeepSeek API key is required',

  /* ── 服务端错误 ─────────────────────────────────────── */
  '缺少或无效的启动令牌': 'Missing or invalid launch token',
  '请求过于频繁，请稍后再试': 'Too many requests, try again shortly',
  '拒绝非本机 Host 的请求': 'Requests from other hosts are rejected',
  '非法的运行 id': 'Invalid run id',
  '找不到这次运行': 'Run not found',
  '找不到该接口': 'Endpoint not found',
  '这次运行没有黑板记录': 'This run has no board record',
  '至少选择一个 Harness': 'Select at least one harness',
  '存在无法识别的 Harness': 'One of the harnesses is not recognised',
  '指令不能为空': 'The instruction cannot be empty',
  '指令过长，上限 20000 字': 'Instruction too long, limit is 20000 characters',
  '工作目录不能为空': 'Working directory cannot be empty',
  '工作目录必须是一个文件夹': 'Working directory must be a folder',
  '没有可用的工作目录：请在工作空间里添加一个具体目录（不能是磁盘根或主目录）':
    'No usable working directory: add a specific folder in Workspace (not a drive root or your home folder)',
  '工作目录无法解析': 'Working directory could not be resolved',
  '该目录不在允许的工作目录范围内': 'That folder is outside the allowed working directories',
  '命令里含有无法安全转义的字符': 'The command contains characters that cannot be escaped safely',
  '参数含无法安全转义的字符（引号、换行或 %）':
    'Arguments contain characters that cannot be escaped safely (quotes, newlines or %)',
  '设为工作区的目录范围过大，等于取消白名单':
    'That folder is too broad to be a workspace; it would defeat the allowlist',
  '不支持的密钥名': 'Unsupported credential name',
  '名称与启动命令不能为空': 'Name and launch command are required',
  '找不到这个 Harness': 'Harness not found',
  '找不到这个自定义 Harness': 'Custom harness not found',
  '先安装并让 icolink 检测到这个 Harness': 'Install this harness so icolink can find it first',
  '这个 Harness 不需要账号登录': 'This harness does not use account sign-in',
  '请求体过大': 'Request body too large',
  '请求体不是合法 JSON': 'Request body is not valid JSON',
  '请求体必须是一个对象': 'Request body must be an object',
  '找不到该地址': 'Address not found',
  '拒绝跨站请求': 'Cross-site request rejected',
  '没有找到可用的终端程序，请在手动终端里运行登录命令':
    'No terminal program found; run the sign-in command manually',

  /* ── 项目（P-309） ─────────────────────────────────── */
  '全部运行': 'All runs',
  '默认项目': 'Default project',
  '项目名称不能为空': 'Project name cannot be empty',
  '未标注': 'Untyped',
  '（已归档）': ' (archived)',
  '这个项目还没有会话': 'No sessions in this project yet',
  '项目': 'Project',
  '新建项目': 'New project',
  '编辑项目': 'Edit project',
  '管理当前项目': 'Manage current project',
  '已归档：历史仍可查，但不能发起新运行。': 'Archived: history stays readable, but new runs are blocked.',
  '项目之间不共享文件与历史。': 'Projects do not share files or history.',
  '给这个项目一个独立的工作目录和默认执行者。': 'Give this project its own working folder and default harnesses.',
  '工作目录': 'Working folder',
  '文件范围': 'File scope',
  '默认 Harness': 'Default harnesses',
  '默认协作模式': 'Default mode',
  '备注': 'Note',
  '归档项目': 'Archive project',
  '取消归档': 'Unarchive',
  '导出项目': 'Export project',
  '项目已保存': 'Project saved',
  '项目已归档': 'Project archived',
  '项目已恢复': 'Project restored',
  '项目：{name}': 'Project: {name}',
  '运行：{id}': 'Run: {id}',

  /* ── 共享工作空间（P-308） ─────────────────────────── */
  '共享工作空间': 'Shared workspace',
  '任务状态': 'Task status',
  '文件': 'Files',
  'Agent 成果': 'Agent outputs',
  '知识': 'Knowledge',
  '刷新': 'Refresh',
  '冻结快照': 'Freeze snapshot',
  '已冻结 · {time}': 'Frozen · {time}',
  '实时视图（运行未结束）': 'Live view (run still active)',
  '{done}/{total} 个任务完成 · {files} 个文件 · {knowledge} 条知识': '{done}/{total} tasks completed · {files} files · {knowledge} knowledge entries',
  '尝试 {n} 次': '{n} attempts',
  '还没有任务记录。': 'No task records yet.',
  '还没有登记到文件。': 'No files registered yet.',
  '还没有成果归属。': 'No outputs attributed yet.',
  '这次运行没有沉淀知识条目。': 'This run produced no knowledge entries.',
  '黑板：{n} 条 · {chars} 字': 'Board: {n} entries · {chars} chars',
  '这次运行没有黑板记录。': 'This run has no board record.',
  '归档': 'Archive',
  '已冻结快照': 'Snapshot frozen',
  '这份快照之前已经冻结': 'This snapshot was already frozen',
  '{tasks} 个任务 · {files} 个文件': '{tasks} tasks · {files} files',
  '未分配': 'Unassigned',

  /* ── 导出（P-307） ─────────────────────────────────── */
  '导出': 'Export',
  'Markdown 报告': 'Markdown report',
  'JSON 结构化数据': 'Structured JSON',
  '完整任务记录': 'Full run record',
  '输入材料引用': 'Input references',
  '生成附件打包': 'Bundle generated files',
  '知识条目': 'Knowledge entries',
  '导出目录': 'Export folder',
  '文本会脱敏；明显是凭据的文件不会打包。同名文件不会被覆盖。': 'Text is redacted; obvious credential files are skipped. Existing files are never overwritten.',
  '开始导出': 'Start export',
  '至少选择要导出的内容。': 'Choose at least one thing to export.',
  '正在打包…': 'Packaging…',
  '已导出：{path}（{size}）': 'Exported: {path} ({size})',
  '导出完成': 'Export complete',

  /* ── 统计（P-310） ─────────────────────────────────── */
  'Agent 统计': 'Agent stats',
  '统计': 'Stats',
  '时间范围': 'Time range',
  '近 7 天': 'Last 7 days',
  '近 30 天': 'Last 30 days',
  '近 90 天': 'Last 90 days',
  '全部': 'All',
  '运行次数': 'Runs',
  '任务成功率': 'Task success rate',
  '平均单步耗时': 'Avg step duration',
  '超时比例': 'Timeout rate',
  '任务重试': 'Task retries',
  '复核通过率': 'Review pass rate',
  'Token 用量': 'Token usage',
  '费用': 'Cost',
  '未知': 'Unknown',
  '按 Harness 比较': 'Compare harnesses',
  '成功率': 'Success rate',
  '平均耗时': 'Avg duration',
  '超时次数': 'Timeouts',
  '复核': 'Reviews',
  '按任务类型': 'By task type',
  '重试': 'Retries',
  '数据来源：{note}': 'Source: {note}',
  '所选范围内没有运行记录，暂时无法统计。': 'No runs in the selected range; stats are unavailable.',
  '{from} 至 {to}': '{from} to {to}',
  '正在统计…': 'Crunching numbers…',

  /* ── 质量检查（O-208）与自检（O-204） ───────────────── */
  '质量：{verdict}': 'Quality: {verdict}',
  '有问题': 'problems found',
  '需要留意': 'worth a look',
  '规则检查发现需要修正的问题': 'Rule checks found issues to fix',
  '规则检查发现需要留意的地方': 'Rule checks found things worth a look',
  '这次检查没有记下具体原因。': 'This check recorded no details.',
  '模型评审：{verdict}{score}': 'Model review: {verdict}{score}',
  '模型评审：未做（结论只由规则决定）': 'Model review: not run (the verdict comes from rules only)',
  '已评分': 'scored',
  '（未给分）': '(no score)',
  '，{score} 分': ', {score} points',
  '正在运行自检（会真实调用一次模型）…': 'Running self-check (this really invokes a model once)…',
  '自检完成': 'Self-check finished',
  // 身份标识：技术缩写在任何语言下都写成同一个样子。
  'SHA-256': 'SHA-256',

  /* ── 零散文案：凭据、历史筛选、任务图、预算 ─────────── */
  '{model} · 凭据不一致': '{model} · credentials do not match',
  '全部时间': 'All time',
  '{n} 个任务': '{n} tasks',
  '这一项没有数据，无法判断是否超限': 'No data for this item, so the limit cannot be checked',
  '继续（放宽一倍）': 'Continue (double the limit)',

  /* ── 工作流编辑器（A-404） ─────────────────────────── */
  '工作流': 'Workflows',
  '等待': 'Waiting',
  '执行中': 'Running',
  '未执行': 'Not run',
  '已跳过': 'Skipped',
  '包含': 'contains',
  '不包含': 'does not contain',
  '等于': 'equals',
  '匹配': 'matches',
  '验证': 'Verify',
  '条件': 'Condition',
  '文件输入': 'File input',
  '文件产出': 'File output',
  '交给一个 Harness 执行': 'Run on a harness',
  '对上游任务做独立复核，不通过就打回重做': 'Independently review the upstream task and send it back if it fails',
  '看上游任务的输出，决定走「成立」还是「不成立」那一侧': 'Inspect the upstream output and choose the true or false side',
  '把已有文件交给下游任务读': 'Give existing files to downstream tasks',
  '要求上游任务交付这些文件': 'Require the upstream task to deliver these files',
  '当前修改还没保存，清空会丢失。继续？': 'The current changes are unsaved and will be lost. Continue?',
  '文件输入只能连到任务节点': 'File input can only connect to a task node',
  '连到「成立」一侧': 'Connect to the "true" side',
  '连到「不成立」一侧': 'Connect to the "false" side',
  '成立': 'True',
  '不成立': 'False',
  '画布是空的：先添加一个任务节点': 'The canvas is empty: add a task node first',
  '节点不存在': 'Node does not exist',
  '不能连到自己': 'A node cannot connect to itself',
  '这条边已经存在': 'This connection already exists',
  '这条边会让流程成环': 'This connection would create a cycle',
  '这个节点已经属于另一个条件分支': 'This node already belongs to another conditional branch',
  '工作流模板': 'Workflow templates',
  '还没有模板。点「新建」从一张空白画布开始。': 'No templates yet. Click "New" to start from an empty canvas.',
  '工作流画布': 'Workflow canvas',
  '添加一个任务节点开始，或者从左侧选择一份模板。': 'Add a task node to start, or pick a template on the left.',
  '节点配置': 'Node settings',
  '定位失败节点': 'Locate failed node',
  '存为模板': 'Save as template',
  '存为工作流模板': 'Save as workflow template',
  '保存的是这次运行的任务图，不含运行状态与产出。': "Saves this run's task graph without run state or outputs.",
  '保存后可以在顶部「工作流」里打开、连线、加条件与验证节点。': 'After saving, open it under "Workflows" to wire nodes, add conditions and verification.',
  '运行 {id} 的流程': 'Workflow from run {id}',
  '已保存为模板「{name}」，可在顶部「工作流」里打开。': 'Saved as template "{name}". Open it under "Workflows".',
  '重跑选中节点': 'Re-run selected node',
  '模板': 'Templates',
  '新建': 'New',
  '删除': 'Delete',
  '运行': 'Run',
  '自动布局': 'Auto layout',
  '适应': 'Fit',
  '放大': 'Zoom in',
  '缩小': 'Zoom out',
  '未保存': 'Unsaved',
  '（未检测到）': ' (not detected)',
  '有未保存的修改，关闭会丢失。确定关闭？': 'There are unsaved changes. Close anyway?',
  '任务 1': 'Task 1',
  '未命名工作流': 'Untitled workflow',
  '{n} 个节点': '{n} nodes',
  '当前修改还没保存，切换会丢失。继续？': 'The current changes are unsaved and will be lost. Continue?',
  '上游输出{op}「{value}」时走成立一侧': 'Takes the "true" side when the upstream output {op} "{value}"',
  '还没有填写文件': 'No files yet',
  '由 {who} 复核，最多改 {n} 版': 'Reviewed by {who}, up to {n} revisions',
  '还没有任务说明': 'No task instructions yet',
  '自动分配': 'Auto-assigned',
  '依赖 {n}': '{n} deps',
  '入口': 'Input',
  '从入口拖到另一个节点': 'Drag from this port to another node',
  '连线': 'Connection',
  '删除这条连线不会删除节点。': 'Deleting this connection does not delete the nodes.',
  '删除连线': 'Delete connection',
  '不指定（自动分配）': 'Unspecified (auto-assign)',
  '标题': 'Title',
  '任务说明': 'Task instructions',
  '这是执行者真正看到的指令。可以用 {{参数名}} 引用启动参数。': 'This is the instruction the executor actually sees. Use {{name}} to reference run parameters.',
  '判断方式': 'Comparison',
  '匹配内容': 'Match value',
  '要匹配的文字': 'Text to match',
  '只看上游任务的输出文本，不读文件。': 'Only the upstream task output text is compared; files are not read.',
  '检查的任务：{name}': 'Checks task: {name}',
  '还没有连接上游任务：从上游任务拉一条线到这个节点。': 'No upstream task yet: drag a line from a task into this node.',
  '一行一个，相对工作目录。': 'One per line, relative to the working directory.',
  '验证者': 'Verifier',
  '验证者最好不是执行者本人。': 'The verifier should be someone other than the executor.',
  '最多尝试次数': 'Max attempts',
  '含第一次。失败后换备用执行者再试。': 'Includes the first try. Retries use the fallback executor.',
  '备用执行者': 'Fallback executor',
  '最多返工次数': 'Max revisions',
  '复核返工次数': 'Max review revisions',
  '0 表示不改，直接接受第一次结果。': '0 means accept the first result without revisions.',
  '必须产出的文件': 'Required outputs',
  '一行一个。留空表示不约定文件名。': 'One per line. Leave empty to leave filenames open.',
  '需要读取的文件': 'Input files',
  '会写进任务说明；文件节点的清单也会自动并进来。': 'Written into the task instructions; file nodes are merged in automatically.',
  '条件分支：走「{side}」一侧（条件节点「{name}」）。': 'Conditional branch: takes the "{side}" side (condition node "{name}").',
  '这个任务带有直接执行条件（{ref} {op}「{value}」）。': 'This task has a direct condition ({ref} {op} "{value}").',
  '删除节点': 'Delete node',
  '删除节点「{name}」？与它相连的线也会一起删除。': 'Delete node "{name}"? Its connections are removed too.',
  '模板设置': 'Template settings',
  '新建模板': 'New template',
  '整体目标': 'Overall goal',
  '任务说明之外的整体背景，会交给每个执行者对齐方向。': 'Background beyond the task instructions, shared with every executor for alignment.',
  '执行默认值': 'Run defaults',
  '模板启动时默认用这些；运行时可以临时改。': 'Used by default when the template runs; can be overridden per run.',
  '预算用尽时': 'When the budget runs out',
  '等授权': 'Wait for approval',
  '降级继续': 'Degrade and continue',
  '最长运行（分钟）': 'Max runtime (minutes)',
  '0 表示用全局设置。': '0 means use the global setting.',
  '启动参数': 'Run parameters',
  '必填': 'Required',
  '默认值': 'Default',
  '删除参数': 'Delete parameter',
  '可选值（逗号分隔）': 'Options (comma separated)',
  '添加参数': 'Add parameter',
  '保存后，带任务图的模板会按「主管模式」的现成图执行：不再请模型重新拆解。': 'Once saved, a template with a task graph runs the graph as-is (lead mode): the model is not asked to re-plan.',
  '未运行': 'Not run',
  '保存后才能运行': 'Save before running',
  '{n} 个节点未成功': '{n} nodes did not succeed',
  '这次运行没有失败的节点。': 'This run has no failed nodes.',
  '这个节点没有对应的任务，不能单独重跑。': 'This node has no matching task and cannot be re-run alone.',
  '重跑被验证的任务': 'Re-run the verified task',
  '重跑节点': 'Re-run node',
  '{label}「{name}」以及它下游的所有节点？已完成的上游会直接复用。': '{label} "{name}" and all downstream nodes? Completed upstream work is reused.',
  '模板需要一个名字': 'The template needs a name',
  '已保存': 'Saved',
  '运行参数': 'Run parameters',
  '这些值会替换模板里的 {{参数名}}。': 'These values replace {{name}} placeholders in the template.',
  '开始运行': 'Start run',
  '删除模板「{name}」？运行记录不会被删除。': 'Delete template "{name}"? Run history is kept.',
  '已删除': 'Deleted',
  '当前修改还没保存，新建会丢失。继续？': 'The current changes are unsaved and will be lost. Continue?',

  /* ── 身份与示例：这些字符串在中英文下本来就一样 ─────── */
  // `t('Harness')` 是统计表第一列；它本身就是英文，译文照抄。
  'Harness': 'Harness',
};

let locale = 'zh';

export function setLocale(next) {
  locale = next === 'en' ? 'en' : 'zh';
  document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
}

export function getLocale() {
  return locale;
}

/** 只替换调用方显式传进来的占位符，避免把别处的 {prompt} 误当变量。 */
function fill(text, params) {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match
  ));
}

export function t(text, params) {
  const source = String(text ?? '');
  const key = source.trim();
  const mapped = locale === 'en' ? EN[key] : undefined;
  return fill(mapped === undefined ? source : mapped, params);
}

const ATTRS = [
  ['data-i18n-title', 'title'],
  ['data-i18n-aria', 'aria-label'],
  ['data-i18n-placeholder', 'placeholder'],
];

/* 文案里的占位符与「空参数」示例在界面上是等宽小字，译文要照着切一遍。
   只按这两种记号重建 <code>，不解析任何 HTML —— CSP 只允许自带脚本，也不该有 innerHTML。 */
const CODE_TOKEN = /\{\w+\}|""/g;

function localizeRich(node) {
  const text = t(node.dataset.i18n);
  const frag = document.createDocumentFragment();
  let cursor = 0;
  for (const match of text.matchAll(CODE_TOKEN)) {
    if (match.index > cursor) frag.append(text.slice(cursor, match.index));
    const code = document.createElement('code');
    code.textContent = match[0];
    frag.append(code);
    cursor = match.index + match[0].length;
  }
  frag.append(text.slice(cursor));
  node.replaceChildren(frag);
}

/** 把带 data-i18n* 的静态节点刷成当前语言；中文时就是原文。 */
export function localizeDom(root = document) {
  for (const node of root.querySelectorAll('[data-i18n]')) {
    // 带 data-i18n-code 的那几句要把占位符渲染成等宽小字，
    // 整段 textContent 会把子元素一起冲掉，所以单独走一条重建路径。
    if (node.hasAttribute('data-i18n-code')) localizeRich(node);
    else node.textContent = t(node.dataset.i18n);
  }
  for (const [attr, target] of ATTRS) {
    for (const node of root.querySelectorAll(`[${attr}]`)) {
      node.setAttribute(target, t(node.getAttribute(attr)));
    }
  }
}
