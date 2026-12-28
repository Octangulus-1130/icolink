/* eslint-disable max-lines -- 词表是单文件数据字典：集中在一个表里才能用静态测试保证中英文键一一对应。 */
/* icolink · 界面文案
 *
 * 中文原文直接当键：调用处读起来还是中文，切换语言只是多一层查表。
 * 带变量的句子用 {name} 这种占位符，值由调用方传入，缺参数时原样保留。
 * 只有界面文案在这里；Harness 的真实输出、用户输入的指令都不经过 t()。
 */

const EN = {
  '计划卡模块不可用，无法生成草稿': 'Plan card is unavailable; cannot create a draft.',
  /* ── 品牌与外壳 ─────────────────────────────────────── */
  'icolink · 协作台': 'icolink',
  侧边栏: 'Sidebar',
  折叠侧边栏: 'Collapse sidebar',
  展开侧边栏: 'Expand sidebar',
  跳到主内容: 'Skip to main content',
  协作模式: 'Mode',
  '重新探测 Harness': 'Detect harnesses again',
  重新探测: 'Detect again',
  '添加自定义 Harness': 'Add a custom harness',
  最近: 'Recent',
  本地连接: 'Local',
  本地服务已连接: 'Local service connected',
  本地服务已断开: 'Local service disconnected',
  设置: 'Settings',
  'default（内置，只读）：Harness {h} · 项目 {p} · 模式 {m} · 配额 {quota} · 高风险确认{confirm}。要跑任务请建具名客户端。':
    'default (built-in, read-only): harnesses {h} · projects {p} · modes {m} · quota {quota} · high-risk confirmation {confirm}. Create a named client to run tasks.',
  'default（内置，可派发）：Harness {h} · 项目 {p} · 模式 {m} · 动作 {a} · 配额 {quota} · 高风险确认{confirm}':
    'default (built-in, can dispatch): harnesses {h} · projects {p} · modes {m} · actions {a} · quota {quota} · high-risk confirmation {confirm}',
  'default（内置，只读）：只能读列表与状态；要跑任务请建具名客户端。':
    'default (built-in, read-only): lists and status only; create a named client to run tasks.',
  已开启: 'on',
  未开启: 'off',
  显示高级设置: 'Show advanced settings',
  搜索设置: 'Search settings',
  '搜索设置（并发、沙箱、预算…）': 'Search settings (concurrency, sandbox, budget…)',
  // UI-04：运行概况、执行环境与错误诊断
  本次运行概况: 'Run summary',
  主要问题: 'Main issue',
  技术详情: 'Technical details',
  查看已有产物: 'View artifacts',
  本次执行环境: 'Run environment',
  阻断: 'Blocked',
  待人工: 'Needs attention',
  总任务: 'Total tasks',
  '{m} 分钟': '{m} min',
  '{n} 个执行者': '{n} harness(es)',
  '{n} 条提醒': '{n} warning(s)',
  '优先 · {mechanism}': 'Prefer · {mechanism}',
  '优先 · 本机不可用': 'Prefer · unavailable here',
  '强制 · {mechanism}': 'Required · {mechanism}',
  '强制 · 本机不可用': 'Required · unavailable here',
  允许: 'Allowed',
  禁止: 'Denied',
  是: 'Yes',
  否: 'No',
  工作目录: 'Working directory',
  系统级沙箱: 'OS sandbox',
  网络访问: 'Network',
  最大并发: 'Max concurrency',
  未设置上限: 'No limit set',
  未选执行者: 'No harness selected',
  '沙箱未启用，不受控': 'Sandbox off; unrestricted',
  '本次勾选了完全访问：会绕过工作目录范围与沙箱，跑完即失效。':
    'Full access is enabled for this run: working-directory limits and the sandbox are bypassed, and it expires when the run ends.',
  '设置要求强制沙箱，但本机没有可用机制：启动会被拒绝，而不是裸跑。':
    'The sandbox is required, but this machine has no usable mechanism: the run will be refused rather than started unisolated.',
  '设置优先沙箱，但本机没有可用机制：这次会按未隔离运行。':
    'The sandbox is preferred, but this machine has no usable mechanism: this run will proceed unisolated.',
  '这些执行者未检测到：{list}': 'These harnesses were not detected: {list}',
  '还没有设置工作目录：发送前会要求选择。':
    "No working directory yet: you'll be asked to choose one before sending.",
  '这是临时故障，可以稍后重试。': 'This looks transient; retry later.',
  '这类失败通常不会自己恢复，先按下面的技术详情修配置再重试。':
    'This usually does not recover by itself; fix the configuration from the technical details before retrying.',
  执行超时: 'Timed out',
  被限流: 'Rate limited',
  网络故障: 'Network failure',
  执行进程异常退出: 'Process exited unexpectedly',
  没有产出: 'No output',
  找不到执行命令: 'Command not found',
  权限不足: 'Permission denied',
  登录或密钥失效: 'Login or key expired',
  额度或余额不足: 'Quota or balance exhausted',
  上下文超长: 'Context too long',
  模型不可用: 'Model unavailable',
  参数不被接受: 'Arguments rejected',
  沙箱不可用: 'Sandbox unavailable',
  工作目录不在允许范围: 'Working folder not allowed',
  执行失败: 'Execution failed',
  '调大单步超时，或把任务拆小；如果 CLI 在等交互输入，也会一直卡到超时。':
    'Raise the step timeout or split the task; a CLI waiting for interactive input will also hang until timeout.',
  '在设置里填对启动命令，或先安装这个 CLI。':
    'Set the correct launch command in settings, or install this CLI first.',
  '检查目标目录的权限与沙箱策略；完全访问不等于修好权限。':
    'Check the target folder permissions and sandbox policy; full access is not a permission fix.',
  '重新登录这个执行者，或检查密钥是否过期。':
    'Sign in to this harness again, or check whether the key expired.',
  '检查项目的工作区根，确认目标目录在允许范围内。':
    'Check the project workspace roots and make sure the target folder is allowed.',
  '本机没有可用的沙箱机制：改用「优先」、安装 bwrap，或换一台支持隔离的机器。':
    'No usable sandbox here: use “prefer”, install bwrap, or move to a machine that supports isolation.',
  '充值或更换可用的密钥 / 模型。': 'Top up, or switch to a usable key / model.',
  关闭设置: 'Close settings',
  '自动（按协议判断）': 'Auto (by protocol)',
  强制开启: 'Force on',
  强制关闭: 'Force off',
  '已强制开启。': 'Forced on.',
  '已强制关闭。': 'Forced off.',
  '自动开启：provider 发 Anthropic，端点只收 OpenAI。':
    'Auto on: the provider speaks Anthropic, the endpoint only accepts OpenAI.',
  '自动关闭：两边协议一致。': 'Auto off: both sides use the same protocol.',
  '自动开启：provider 发 OpenAI，端点只收 Anthropic（反向转译）。':
    'Auto on: the provider speaks OpenAI while the endpoint only accepts Anthropic (reverse translation).',
  '判断不出端点协议，默认关闭；确有必要再手动开启。':
    'The endpoint protocol is unclear, so it stays off; turn it on manually only if you are sure.',
  '先填接口地址，才能判断要不要转译。': 'Fill in an endpoint first; only then can the protocol be compared.',
  '会写进它当前使用的 provider；换 provider 也照样生效。':
    'Written into the provider it currently uses; still applies if you switch providers.',
  '通过环境变量 {name} 传给 CLI。': 'Passed to the CLI through the {name} environment variable.',
  '这个 Harness 优先使用它自己的凭据库。这里的密钥会作为环境变量传入，但如果改了不生效，请改它的凭据库。':
    'This harness prefers its own credential store. The key here is passed as an environment variable; if a change has no effect, update that store instead.',
  产出: 'Outputs',
  续跑: 'Resume',
  分支: 'Branch',
  质量: 'Quality',
  质量检查: 'Quality check',
  这次运行的产出: 'Files from this run',
  '{n} 个文件': '{n} files',
  '这次运行没有记录到文件产出。': 'This run recorded no files.',
  // 输入材料（A-408）
  材料: 'Materials',
  这次运行带的材料: 'Materials for this run',
  '这次运行没有带输入材料。': 'This run had no input materials.',
  '{n} 份材料': '{n} materials',
  文本: 'Text',
  '已抽取 {n} 字': 'Extracted {n} chars',
  '图片（未做 OCR）': 'Image (no OCR)',
  未做文本抽取: 'No text extraction',
  没有可信正文: 'No reliable text',
  超出解析预算: 'Over the parsing budget',
  不在工作目录: 'Outside the working directory',
  未知状态: 'Unknown status',
  // 「解析失败」「文件已不在」已有词条，直接复用，别在这里重复定义。
  '只显示前 {n} 字。': 'Showing the first {n} characters.',
  '任务 {id}': 'Task {id}',
  共享: 'Shared',
  续跑这次运行: 'Resume this run',
  开始续跑: 'Start resume',
  这次运行无法续跑: 'This run cannot be resumed',
  已开始续跑: 'Resume started',
  '已完成的任务不会重跑，成果以文件引用注入下游；原运行保持只读。':
    'Finished tasks are not rerun; their files are passed downstream by reference. The original run stays read-only.',
  '续跑自 {id}': 'Resumed from {id}',
  '分支自 {id}': 'Branched from {id}',
  从这次运行分出一支: 'Branch from this run',
  '可以改指令或协作模式；原运行保持只读，成果与它分开。':
    'Change the prompt or mode. The original run stays read-only and keeps its own outputs.',
  新指令: 'New prompt',
  沿用原模式: 'Same mode',
  创建分支: 'Create branch',
  已创建分支: 'Branch created',
  /* ── 产物预览（P-306） ───────────────────────────────── */
  附件内容: 'Attachment contents',
  '正在读取…': 'Reading…',
  读不出这个产物: 'Cannot read this artifact',
  类型: 'Type',
  大小: 'Size',
  归属: 'Role',
  任务: 'Task',
  执行者: 'Harness',
  解析状态: 'Extraction',
  '文件过大，未计算': 'Too large; not hashed',
  重复文件: 'Duplicate',
  与另一条产物的内容相同: 'Same content as another artifact',
  路径: 'Path',
  输入材料: 'Input',
  任务产出: 'Task output',
  最终交付: 'Final deliverable',
  文件已不在: 'File is gone',
  '第 {from}–{to} 字，共 {total} 字': 'Characters {from}–{to} of {total}',
  '第 {from}–{to} 字 · 文件较大，只读了前 {size}':
    'Characters {from}–{to} · large file, only the first {size} was read',
  '第 {from}–{to} 字 · 只预览了前 {size}，预览窗口到此为止；全文请下载原件':
    'Characters {from}–{to} · preview limited to the first {size}; download the original for the full text',
  下载原件: 'Download original',
  下载失败: 'Download failed',
  上一段: 'Previous',
  下一段: 'Next',
  '类型：{type}': 'Type: {type}',
  '下面是抽取出的正文；原件仍在磁盘上，Harness 读的是原件。':
    'This is the extracted text. The original stays on disk, and that is what the harness reads.',
  /* 附件解析状态（P-305）：每一种都要能解释「为什么读不出内容」。 */
  未提取: 'Not extracted',
  未抽出正文: 'No extractable text',
  解析超时: 'Extraction timed out',
  解析失败: 'Extraction failed',
  超过解析上限: 'Over the extraction limit',
  超出本批解析预算: 'Batch extraction budget used up',
  正文副本未写成: 'Text copy not written',
  解析已取消: 'Extraction cancelled',
  '未装 OCR 引擎': 'No OCR engine',
  'OCR 未识别出文字': 'OCR found no text',
  'OCR 超时': 'OCR timed out',
  'OCR 失败': 'OCR failed',
  '本次 OCR 张数已用完': 'OCR image quota used up',
  '本机没有 OCR 引擎，图片按原文件交给支持图片输入的 Harness。':
    'No OCR engine on this machine; the image is passed through as a file to a vision-capable harness.',
  'OCR 跑完了，但没有识别出文字（模糊、纯图形或语言包不匹配）。':
    'OCR finished but recognized no text (blurry, graphic-only, or missing language data).',
  'OCR 超时，正文没有抽出来。': 'OCR timed out; no text was produced.',
  'OCR 引擎出错，正文没有抽出来。': 'The OCR engine failed; no text was produced.',
  '本次上传的 OCR 张数已用完，这张按原文件传递。':
    'The OCR quota for this upload is used up; this image is passed through as a file.',
  '这类文件不做文本抽取（图片、压缩包或未知二进制）。':
    'No text extraction for this kind (image, archive, or unknown binary).',
  '解析跑完了，但没有可信正文（可能是扫描件或编码字体）。':
    'Parsing finished but produced no trustworthy text (likely a scan or a CID-encoded font).',
  '解析超时，正文没有抽出来。': 'Extraction timed out; no text was produced.',
  '解析线程崩溃，正文没有抽出来。': 'The extraction worker crashed; no text was produced.',
  '文件超过单份解析上限，没有抽取。': 'The file exceeds the per-document extraction limit.',
  '这一批附件的解析预算已用完。': 'The extraction budget for this batch is used up.',
  '解析队列已满，稍后重新上传可以再试。': 'The extraction queue is full; upload again later to retry.',
  '正文抽出来了，但副本没有写成。': 'Text was extracted but the copy could not be written.',
  '解析被取消。': 'Extraction was cancelled.',
  '可读副本已不存在；原件是二进制，无法按文本预览。':
    'The readable copy is gone; the original is binary and cannot be previewed as text.',
  '这是二进制文件，无法按文本预览。': 'This is a binary file and cannot be previewed as text.',
  产物元数据保留: 'Keep artifact metadata',
  '单位是天；0 表示永久保留。只清理索引，不会删除工作区里的文件。':
    'In days; 0 keeps it forever. Only the index is pruned; files in the workspace are never deleted.',
  关闭: 'Close',
  关闭黑板: 'Close board',
  最小化: 'Minimize',
  最大化: 'Maximize',
  还原: 'Restore',

  /* ── 顶栏与舞台 ─────────────────────────────────────── */
  新会话: 'New session',
  '选择 Harness，写下一条指令。': 'Pick harnesses, then write an instruction.',
  未选择: 'None selected',
  '已选 {n}': '{n} selected',
  黑板: 'Board',
  停止: 'Stop',
  新建会话: 'New session',
  汇总: 'Summary',
  复制: 'Copy',
  复制全文: 'Copy all',
  已复制: 'Copied',
  复制失败: 'Copy failed',
  完成: 'Done',
  指令: 'Instruction',
  '描述任务。': 'Describe the task.',
  汇总者: 'Summarizer',
  自动: 'Auto',
  选择工作目录: 'Choose working directory',
  结束后汇总: 'Summarize at the end',
  完全访问: 'Full access',
  新会话默认: 'New sessions',
  轮数: 'Rounds',
  '默认单步超时（秒）': 'Default step timeout (s)',
  发送: 'Send',
  '发送中…': 'Sending…',
  运行中: 'Running',

  /* ── Harness 列表 ───────────────────────────────────── */
  '未安装 · 找不到命令': 'Not installed · command not found',
  默认模型: 'Default model',
  // 这行小字挤在模型名后面，英文状态词必须短，否则在侧栏里会被省略号截掉。
  '{model} · 自检失败': '{model} · check failed',
  '{model} · 缺凭据': '{model} · no key',
  '{model} · 未检测到登录或 API Key': '{model} · no sign-in or API key detected',
  自定义: 'Custom',
  实验: 'Experimental',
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
  '{n} 个未检测到登录或 API Key': 'No sign-in or API key detected: {n}',
  '{n} 个自检失败': '{n} failed self-check',
  '只显示本机已安装的 Harness；点名字可以配置它。':
    'Only installed harnesses are listed; click a name to configure it.',
  '另有 {n} 个未安装 · 显示': '{n} more not installed · show',
  '收起未安装的 {n} 个': 'Hide {n} not installed',
  还没有会话: 'No sessions yet',
  '（无指令）': '(no instruction)',
  '（还没有输出）': '(no output yet)',
  '{n} 个参与者': 'Participants: {n}',
  '{n} 个参与者 · {live}': 'Participants: {n} · {live}',

  /* ── 运行状态 ───────────────────────────────────────── */
  准备中: 'Preparing',
  已完成: 'Done',
  部分完成: 'Partly done',
  排队: 'Queued',
  输出中: 'Streaming',
  无输出: 'No output',
  待启动: 'Pending',
  已排队: 'Queued',
  正在重试: 'Retrying',
  重试中: 'Retrying',
  '超时后被终止，没有留下完整输出。': 'Timed out and killed before it could finish writing.',
  '等同一 Harness 收工': 'waiting for the same harness',
  '（该 Harness {n} 个排队）': ' ({n} in this harness queue)',
  等全局并发槽: 'waiting for a global slot',
  '已完成 {n}': 'Done {n}',
  '执行中 {n}': 'Running {n}',
  '等待中 {n}': 'Waiting {n}',
  '第 {n}/{total} 轮': 'round {n}/{total}',
  '换 {name} 重试': 'retrying with {name}',
  '全局 {active}/{limit} 运行': 'running {active}/{limit}',
  '全局 {n} 排队': '{n} queued',
  '{time}更新': 'updated {time}',
  主管: 'Lead',
  执行: 'Worker',
  参与: 'Member',
  含子代理: 'subagents',
  '第 {n} 轮': 'round {n}',
  正在计时: 'timing…',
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
  未知错误: 'Unknown error',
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
  刚刚: 'just now',
  '{n} 分钟前': '{n} min ago',
  '{n} 小时前': '{n} h ago',

  /* ── 指令台提示 ─────────────────────────────────────── */
  // 模式怎么跑改由窗口中央那段大字描述承担，这里只留「挡住你的事」。
  '先在左侧勾选参与协作的 Harness。': 'Select at least one harness on the left.',
  '选中的 {n} 个都还没就绪，先补齐 {key}。': 'None of the {n} selected harnesses is ready. Set {key} first.',
  '{names} 尚未就绪，这一轮可能拿不到结果。': '{names} not ready — this run may come back empty.',
  '先勾选至少一个 Harness。': 'Select at least one harness first.',
  // 运行时允许翻历史，所以这条不再是「不许翻」，而是解释「为什么发不出去」。
  // 不提颜色也不提位置：侧栏收起时列表是隐藏的，指路会指到一个看不见的东西。
  '另一个会话还在运行：可以先停止它，或者在最近记录里点回那一条。':
    'Another session is still running. Stop it first, or pick it from Recent to go back.',
  '实时连接中断，改为定时刷新。': 'Live connection lost, falling back to polling.',
  '实时刷新失败（{reason}），正在自动重试…': 'Live refresh failed ({reason}); retrying automatically…',
  '本次协作{status}{note}': 'This run {status}{note}',
  '：{note}': ': {note}',
  '已重新探测本机 Harness。': 'Harnesses re-detected.',

  /* ── 共享黑板 ───────────────────────────────────────── */
  共享黑板: 'Shared board',
  尚未开始: 'Not started',
  已取消: 'Cancelled',
  正在同步: 'Syncing',
  已归档: 'Archived',
  '还没有参与者登记。': 'No participants registered yet.',
  '这次运行还没有黑板记录。': 'This run has no board yet.',

  /* ── 设置 ───────────────────────────────────────────── */
  通用: 'General',
  界面语言: 'Interface language',
  简体中文: '简体中文',
  // 语言名不翻译：英文界面下它也得写成 English，否则用户不知道该选哪个。
  English: 'English',
  主题: 'Theme',
  跟随系统: 'System',
  浅色: 'Light',
  深色: 'Dark',
  最近记录条数: 'Recent sessions shown',
  历史保留条数: 'History retained',
  '「最近记录条数」只决定侧栏显示几条；「历史保留条数」才是磁盘上真正留下多少条运行记录——调大之后统计能看到更早的运行，调小会立即删除超出部分且不可撤销。':
    '“Recent sessions shown” only controls the sidebar; “History retained” is how many runs actually stay on disk — raise it so stats can see older runs; lowering it deletes the excess immediately and cannot be undone.',
  '历史保留条数调小，已删除 {count} 条旧记录': 'Retention lowered; {count} old run(s) were deleted.',
  运行时: 'Runtime',
  同时运行上限: 'Parallel limit',
  '同一 Harness 并发上限': 'Per-harness concurrency',
  '同一个 CLI 同时最多跑几个任务，默认 1。多数 CLI 共用一份登录态和会话目录，同时开多个会互相干扰；不同 Harness 之间仍可并行。':
    'How many tasks one CLI may run at once. Default 1: most CLIs share a single login and session directory, so parallel runs interfere. Different harnesses still run in parallel.',
  '单步超时（秒）': 'Step timeout (s)',
  透传环境变量: 'Extra environment variables',
  允许为单次任务开启: 'Allow per-task opt-in',
  '打开后，输入区才会出现「本次完全访问」开关；每次任务仍要单独勾选并确认。关掉它，进行中的运行不受影响，新的运行一律只能用工作目录。':
    'Turn this on to show the “Full access for this task” switch in the composer. Every task still needs its own tick and confirmation. Turning it off leaves running tasks alone; new runs can only use the working directories.',
  崩溃后自动恢复: 'Resume after a crash',
  打开后自动续跑可安全恢复的运行: 'Continue safely recoverable runs automatically',
  '只处理「可以安全自动恢复」的那一类：崩溃瞬间没有节点在跑。当时有节点在跑、或已有失败节点的运行仍要人工确认，不会自己开跑。只对常驻服务生效；命令行里的 recover 始终是只读巡检。':
    'Only runs that are safe to resume automatically are touched: those with no task mid-flight when the process died. Runs that had a task running, or already had failures, still wait for a human. Applies to the background service only; recover on the command line always stays read-only.',
  旧版全局透传已停用: 'Legacy global passthrough is off',
  '这些变量已不再自动下发：{names}': 'These variables are no longer passed automatically: {names}',
  '这些变量以前会交给所有 Harness。现在每个 Harness 各自授权；在对应 Harness 的「高级选项」里重新添加后才会生效。':
    'They used to be given to every harness. Each harness now grants its own; add them again under that harness’s Advanced options to make them take effect.',
  清除这条记录: 'Clear this record',
  '已清除旧版透传记录。': 'Legacy passthrough record cleared.',
  本次完全访问: 'Full access for this task',
  '只对本次任务生效：允许 Harness 在工作目录之外读写；发送前会再确认一次':
    'Applies to this task only: lets harnesses read and write outside the working directory. You will be asked to confirm again before sending.',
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
  任务预算: 'Task budget',
  '留空表示不限。超限后按下面的策略处置；Token 与费用拿不到真实用量时会显示「未知」，不会估一个数字。':
    'Leave a field empty for no limit. The policy below decides what happens when a limit is hit. When real token and cost usage is unavailable it is shown as “unknown”; icolink does not estimate a number.',
  '总时长（秒）': 'Total duration (s)',
  最大协作轮数: 'Max rounds',
  '最大 Agent 数': 'Max agents',
  '输出总量（千字）': 'Max output (k chars)',
  并发任务上限: 'Max concurrent tasks',
  超限策略: 'When a limit is hit',
  停下来等授权: 'Stop and ask for approval',
  '不再开新任务，用已有产出收尾': 'Start no new tasks; finish with what exists',

  保存设置: 'Save settings',

  /* ── 网络行为（P-312） ──────────────────────────────── */
  网络行为: 'Network behavior',
  'icolink 只在本机回环上和界面对话。会主动发出去的请求只有下面几条，逐条写明发到哪、什么时候发；这份清单与代码里的请求调用点由测试逐条核对。':
    'icolink only talks to the UI over loopback. The requests it does send are listed below, each with its destination and trigger; a test keeps this list in step with the actual call sites.',
  '推理请求由各 Agent CLI 自己发出，icolink 既不代理也不记录它的去向（开了「协议转译」时除外，那一层会经过本机）。':
    'Inference requests are made by each agent CLI itself. icolink neither proxies nor records them (except through an enabled protocol relay, which passes through this machine).',

  /* ── 关于与更新 ─────────────────────────────────────── */
  关于: 'About',
  未知版本: 'Unknown version',
  检查更新: 'Check for updates',
  '更新到 {version}': 'Update to {version}',
  '正在检查更新…': 'Checking for updates…',
  '当前已是最新版本（{version}）。': 'You are on the latest version ({version}).',
  '发现新版本 {version}（当前 {current}）。确认后会下载并自动重启。':
    'Version {version} is available (you have {current}). It will download and restart after you confirm.',
  '正在下载并应用更新，完成后会自动重启…':
    'Downloading and applying the update; icolink will restart when it finishes…',
  '已更新到 {version}，正在重启…': 'Updated to {version}; restarting…',
  '更新完成，正在重启 icolink。': 'Update complete. Restarting icolink.',
  'macOS 版目前是 ad-hoc 签名（未公证）：从网络下载后首次打开可能被 Gatekeeper 拦截，需右击选「打开」，或核对摘要后运行 scripts/install-mac.sh --clear-quarantine。macOS 打包版不支持应用内自动更新，请从 Release 下载新的 mac zip/dmg 并替换 iColink.app。':
    'The macOS build is ad-hoc signed (not notarized): the first launch after downloading may be blocked by Gatekeeper; right-click and choose Open, or verify the checksum and run scripts/install-mac.sh --clear-quarantine. In-place auto-update is not supported for the packaged macOS app; download the new mac zip/dmg from the release and replace iColink.app.',

  /* ── Harness 详情 ───────────────────────────────────── */
  当前状态: 'Status',
  登录与凭据: 'Sign-in & credentials',
  启动命令: 'Launch command',
  '参数模板，一行一个；{prompt} 会被替换成指令':
    'Arguments, one per line; {prompt} is replaced by the instruction',
  指令传入方式: 'Instruction delivery',
  命令行参数: 'Command argument',
  标准输入: 'Standard input',
  模型名: 'Model name',
  附件: 'Attach',
  文件夹: 'Folder',
  选择文件: 'Choose files',
  选择文件夹: 'Choose a folder',
  移除附件: 'Remove attachment',
  已转文本: 'text copy',
  '上传失败：服务返回的格式不正确': 'Upload failed: the service returned an unexpected response.',
  '正在上传 {n} 个文件…': 'Uploading {n} files…',
  '正在上传 {name}…': 'Uploading {name}…',
  '切换项目后已清空旧项目的附件（{n} 个）。':
    'Switched project; cleared {n} attachment(s) from the previous project.',
  '项目或工作目录在传输期间已切换，这次上传没有加入当前会话。':
    'The project or working directory changed during the upload, so it was not added to this session.',
  '有 {n} 个文件没有上传：{why}': '{n} files were not uploaded: {why}',
  '有 {n} 个文件没有上传。': '{n} files were not uploaded.',
  '超出数量上限 {n} 个': '{n} exceeded the count limit',
  '超过单文件大小上限 {n} 个': '{n} exceeded the per-file size limit',
  '文件名不合法 {n} 个': '{n} had invalid file names',
  模型: 'Model',
  模型与接口: 'Model and endpoint',
  高级选项: 'Advanced',
  '自定义模型名…': 'Custom model name…',
  '{model}（当前值）': '{model} (current)',
  '{model}（当前值，不在清单里）': '{model} (current, not in the list)',
  调用超时: 'the call timed out',
  命令输出里没有模型清单: 'the command printed no model list',
  连不上这个接口地址: 'the endpoint is unreachable',
  接口返回的不是模型清单: 'the endpoint did not return a model list',
  清单是空的: 'the list is empty',
  未知原因: 'unknown reason',
  重新读取: 'Reload',
  '默认（由 CLI 决定）': 'Default (chosen by the CLI)',
  当前模型: 'Model in use',
  '由 Harness 自己决定': 'Chosen by the harness',
  未指定: 'Not set',
  '这个 Harness 不支持设置模型名': 'This harness does not support setting a model name',
  接口地址: 'API base URL',
  '接口地址必须以 http:// 或 https:// 开头': 'The base URL must start with http:// or https://',
  '接口地址格式不正确，请重新填写': 'That base URL is not valid; please check it',
  接口地址不能带用户名或密码: 'The base URL must not contain a username or password',
  '这个 Harness 没有可用的接口地址开关': 'This harness has no base URL switch',
  协议转译: 'Protocol relay',
  '这个 Harness 用不上协议转译': 'This harness cannot use the protocol relay',
  '先填接口地址：转译层要知道往哪里转发': 'Fill in the base URL first: the relay needs a destination',
  恢复默认: 'Restore defaults',
  移除: 'Remove',
  重新检测: 'Detect again',
  运行自检: 'Run self-check',
  能力自检: 'Capabilities',
  已确认: 'Verified',
  声明支持: 'Declared',
  声明不支持: 'Declared unsupported',
  未验证: 'Unverified',
  '本机确认 {ok}/{total} 项': '{ok}/{total} verified on this machine',
  '尚未检测：以下为预设声明，{n} 项未知': 'Not probed yet: preset declarations only, {n} unknown',
  'CLI 版本已变化，建议重新检测': 'CLI version changed, probe again',
  '{time}检测': 'checked {time}',
  '正在读取帮助信息…': 'Reading --help…',
  '能力检测失败：{reason}': 'Capability probe failed: {reason}',
  标准输入接收指令: 'Reads prompt from stdin',
  '指令可以走 stdin，不出现在命令行参数里':
    'The prompt can go through stdin instead of command-line arguments',
  流式输出: 'Streaming output',
  '执行过程中就能看到输出，而不是等结束才吐一次': 'Shows output while it runs, not only at the end',
  结构化结果: 'Structured output',
  '能输出 JSON / 事件流，便于程序解析': 'Can emit JSON or an event stream for tooling',
  非交互下调工具: 'Tools in non-interactive mode',
  '能读写文件、执行命令，而不只是对话': 'Can read and write files and run commands, not just chat',
  权限档位可切换: 'Switchable permission modes',
  '有工作目录/完全访问这类权限开关': 'Has working-directory / full-access permission switches',
  会话可恢复: 'Resumable sessions',
  '能接着上一次会话继续，而不是每次从零开始': 'Can continue a previous session instead of starting over',
  可追加工作目录: 'Extra writable directories',
  单次任务里额外开一个目录的读写权限: 'Can grant one extra directory per run',
  '可挂 MCP': 'MCP support',
  '能加载 MCP server 扩展工具': 'Can load MCP servers for extra tools',
  可按任务选模型: 'Per-run model selection',
  '每次调用都能指定模型，而不是只能改全局配置': 'Can choose a model per run instead of editing global config',
  可发现模型清单: 'Model list discovery',
  '能列出当前账号可用的模型，而不是只能手填一个名字':
    'Can list the models available to the account instead of typing a name',
  图片输入: 'Image input',
  '能把图片作为输入交给模型（多模态）': 'Can pass images to the model (multimodal)',
  并发会话隔离: 'Concurrent session isolation',
  '同时跑多个任务时互不串会话，决定同一个 Harness 能不能并发':
    'Keeps concurrent tasks in separate sessions; decides whether this harness can run in parallel',
  未检测到安装: 'No installation detected',
  没有可执行的命令: 'No command to run',
  '入口尚未定位，先完成安装检测': 'The entry point is not located yet; complete installation detection first',
  帮助信息为空: 'The help text is empty',
  '没有在这些位置找到安装：{roots}': 'No installation found in these locations: {roots}',
  保存: 'Save',
  入口脚本: 'Entry script',
  实际命令: 'Resolved command',
  安装位置: 'Install location',
  说明: 'Note',
  状态: 'State',
  版本: 'Version',
  未安装: 'Not installed',
  自检失败: 'Self-check failed',
  可用: 'Usable',
  未检测到: 'Not detected',
  内置预设: 'Built-in preset',
  '（读不到模型清单：{reason}）': '(Could not read the model list: {reason})',
  '（读不到模型清单）': '(Could not read the model list)',
  命令无法安全调用: 'Command cannot be invoked safely',
  命令启动失败: 'Failed to start the command',
  模型由它自己的设置决定: 'Chosen in its own settings',
  '转译层没有启动，请求直接发出。': 'The relay is not running; requests go out directly.',
  '选中的 {n} 个都还没登录，先在详情页完成登录。':
    'All {n} selected harnesses are signed out; sign in from their detail pages.',
  '选中的 {n} 个都还没就绪，先补齐各自的凭据。':
    'All {n} selected harnesses are missing credentials; fill in each one.',
  '选中的 {n} 个都还没就绪，先在详情页完成配置。':
    'All {n} selected harnesses are not ready; finish their setup on the detail pages.',
  '这个 Harness 没有声明需要的密钥名。': 'This harness declares no credential names.',
  '供 {name} 使用': 'Used by {name}',
  已配置: 'Set',
  未配置: 'Not set',
  '已保存，留空则不修改': 'Saved; leave blank to keep it',
  粘贴密钥后点右侧保存: 'Paste the key, then save',
  更新: 'Update',
  清除: 'Clear',
  '先粘贴密钥再保存。': 'Paste a key before saving.',
  '保存中…': 'Saving…',
  '{key} 已保存': '{key} saved',
  '{key} 已清除': '{key} cleared',
  已检测到本地登录记录: 'Local sign-in record found',
  '已配置 API Key，可直接使用': 'API key configured; ready to use',
  '已检测到环境变量里的 API Key，可直接使用': 'API key found in environment variables; ready to use',
  '已检测到它的本地配置（API Key / 自定义供应商）': 'Local configuration found (API key / custom provider)',
  '未检测到账号登录记录；如果这个 CLI 已经自己配好 API Key 或自定义供应商，可以忽略':
    'No account sign-in record found; ignore this if the CLI is already configured with an API key or custom provider',
  '可选：在 icolink 里填 API Key 后会作为环境变量传给这个 CLI；它已经自己配好的话，留空即可。':
    'Optional: an API key entered here is passed to this CLI as an environment variable; leave it blank if the CLI is already configured.',
  打开登录终端: 'Open sign-in terminal',
  '先让 icolink 检测到这个 Harness 的安装位置': 'Let icolink locate this harness first',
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

  /* ── 添加自定义 Harness ─────────────────────────────── */
  'D:\\tools\\agent.exe 或 agent': 'D:\\tools\\agent.exe or agent',
  '例如 My Agent': 'e.g. My Agent',
  '参数模板，用空格分隔；{prompt} 会被替换成指令':
    'Arguments separated by spaces; {prompt} is replaced by the instruction',
  取消: 'Cancel',
  添加: 'Add',
  '名称和启动命令都要填。': 'Name and launch command are both required.',
  '已添加「{name}」': 'Added {name}',

  /* ── 工作空间 ───────────────────────────────────────── */
  运行工作空间: 'Run workspace',

  '{n} 个目录不存在，已忽略。': 'Folders not found (ignored): {n}.',
  '留空会沿用当前工作目录。': 'Leave empty to keep the current working directory.',
  '保存后切换到该工作目录。': 'Saving switches to this working directory.',
  '保存后会把这个目录设为工作目录。': 'Saving sets this folder as the working directory.',
  '最多保存 8 个工作目录，先在下方移除一个。':
    'Up to 8 working directories can be saved; remove one below first.',
  '最多保存 8 个工作目录，先在输入区左侧的「工作目录」里移除一个。':
    'Up to 8 working directories can be saved; remove one in the Working directory dialog first.',
  '这个工作目录不存在或不可用，请换一个。':
    'That working directory does not exist or cannot be used; try another.',
  已保存的工作目录: 'Saved working directories',
  '至少保留一个工作目录。': 'Keep at least one working directory.',
  '移除工作目录：{path}': 'Remove working directory: {path}',
  '已移除工作目录。': 'Working directory removed.',

  /* ── 启动与错误 ─────────────────────────────────────── */
  启动信息缺失: 'Launch info missing',
  '从托盘菜单退出 icolink，再重新打开就行。': 'Quit icolink from the tray menu, then reopen it.',
  正在连接本地服务: 'Connecting to the local service',
  '读取 Harness 列表…': 'Reading harnesses…',
  连不上本地服务: 'Cannot reach the local service',
  '从托盘菜单「退出 icolink」后再重新打开试试。':
    'Quit icolink from the tray menu, then reopen it and try again.',
  '连不上本地服务，进程可能已经退出了': 'Cannot reach the local service; the process may have exited',
  令牌已失效: 'Token expired',
  '从托盘菜单「退出 icolink」后再重新打开 icolink。': 'Quit icolink from the tray menu, then reopen icolink.',
  '请求失败（{status}）': 'Request failed ({status})',
  '请求超时，本地服务没有在预期时间内响应':
    'The request timed out; the local service did not respond in time.',
  服务返回了无法解析的内容: 'The local service returned a response that could not be read.',

  /* ── 后端提供的模式与预设说明 ───────────────────────── */
  广播: 'Broadcast',
  圆桌: 'Roundtable',
  接力: 'Relay',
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
  'OpenCode 非交互单轮运行': 'OpenCode non-interactive single run',
  'Qwen Code CLI': 'Qwen Code CLI',
  '本地模型，需要先 ollama pull': 'Local model; run ollama pull first',
  'Aider 单条消息模式，可能在仓库里留下改动': 'Aider single-message mode; may leave changes in the repo',
  'GitHub Copilot 命令行（实验性）': 'GitHub Copilot CLI (experimental)',
  'WorkBuddy 自带的 codebuddy CLI，非交互打印模式':
    'WorkBuddy built-in codebuddy CLI, non-interactive print mode',
  'DeepSeek Harness 的 headless 单轮模式': 'DeepSeek Harness headless single turn',
  '需要 DeepSeek API Key；dsh 以自己的凭据库为准，改 key 要改那里':
    'Needs a DeepSeek API key; dsh uses its own credential store, so change the key there',
  '自定义 Harness': 'Custom harness',
  '在终端里运行 claude，按提示用 Anthropic 账号完成授权；也可以直接配 ANTHROPIC_API_KEY（或接口地址 + 兼容网关）。':
    'Run claude in a terminal and authorize with your Anthropic account; you can also set ANTHROPIC_API_KEY directly (optionally with a custom endpoint).',
  '运行 codex login，用 ChatGPT 账号完成授权；也可以在 config.toml 配自定义供应商，或填 OPENAI_API_KEY，都不需要账号登录。':
    'Run codex login and authorize with your ChatGPT account; alternatively configure a custom provider in config.toml or set OPENAI_API_KEY — no account sign-in needed.',
  '运行 gemini，按提示用 Google 账号登录；也可以填 GEMINI_API_KEY（可配 GOOGLE_GEMINI_BASE_URL 走兼容网关）。':
    'Run gemini and sign in with Google; you can also set GEMINI_API_KEY (optionally with GOOGLE_GEMINI_BASE_URL for a compatible gateway).',
  '运行 cursor-agent login，按提示在浏览器里完成授权；也可以直接填 CURSOR_API_KEY（脚本 / CI 用的那条路）。':
    'Run cursor-agent login and authorize in the browser; you can also set CURSOR_API_KEY (the script / CI path).',
  '运行 opencode auth login 选择提供商完成授权；也可以直接填提供商的 API Key（环境变量方式），或在 opencode.json 里配自定义供应商。':
    'Run opencode auth login to authorize a provider; you can also enter a provider API key (environment-variable method) or configure a custom provider in opencode.json.',
  '运行 qwen，按提示用 Qwen 账号登录；也可以填 OPENAI_API_KEY + 接口地址（OpenAI 兼容网关），或在它自己的 settings.json 里配置提供商。':
    'Run qwen and sign in with your Qwen account; you can also set OPENAI_API_KEY with an endpoint (OpenAI-compatible gateway), or configure a provider in its settings.json.',
  '在终端里运行一次 codebuddy 并完成账号登录；也可以填 CODEBUDDY_API_KEY（走第三方模型服务时配 CODEBUDDY_BASE_URL），不需要登录账号。':
    'Run codebuddy once in a terminal and sign in; you can also set CODEBUDDY_API_KEY (with CODEBUDDY_BASE_URL for third-party model services) — no account sign-in needed.',

  /* ── 服务端错误 ─────────────────────────────────────── */
  缺少或无效的启动令牌: 'Missing or invalid launch token',
  '请求过于频繁，请稍后再试': 'Too many requests, try again shortly',
  '拒绝非本机 Host 的请求': 'Requests from other hosts are rejected',
  '非法的运行 id': 'Invalid run id',
  找不到这次运行: 'Run not found',
  找不到该接口: 'Endpoint not found',
  这次运行没有黑板记录: 'This run has no board record',
  '至少选择一个 Harness': 'Select at least one harness',
  '存在无法识别的 Harness': 'One of the harnesses is not recognised',
  指令不能为空: 'The instruction cannot be empty',
  '指令过长，上限 20000 字': 'Instruction too long, limit is 20000 characters',
  工作目录不能为空: 'Working directory cannot be empty',
  工作目录必须是一个文件夹: 'Working directory must be a folder',
  '没有可用的工作目录：请在工作空间里添加一个具体目录（不能是磁盘根或主目录）':
    'No usable working directory: add a specific folder in Workspace (not a drive root or your home folder)',
  工作目录无法解析: 'Working directory could not be resolved',
  该目录不在允许的工作目录范围内: 'That folder is outside the allowed working directories',
  命令里含有无法安全转义的字符: 'The command contains characters that cannot be escaped safely',
  '参数含无法安全转义的字符（引号、换行或 %）':
    'Arguments contain characters that cannot be escaped safely (quotes, newlines or %)',
  '设为工作区的目录范围过大，等于取消白名单':
    'That folder is too broad to be a workspace; it would defeat the allowlist',
  不支持的密钥名: 'Unsupported credential name',
  名称与启动命令不能为空: 'Name and launch command are required',
  '找不到这个 Harness': 'Harness not found',
  '找不到这个自定义 Harness': 'Custom harness not found',
  '先安装并让 icolink 检测到这个 Harness': 'Install this harness so icolink can find it first',
  '这个 Harness 不需要账号登录': 'This harness does not use account sign-in',
  请求体过大: 'Request body too large',
  '请求体不是合法 JSON': 'Request body is not valid JSON',
  请求体必须是一个对象: 'Request body must be an object',
  找不到该地址: 'Address not found',
  拒绝跨站请求: 'Cross-site request rejected',
  '没有找到可用的终端程序，请在手动终端里运行登录命令':
    'No terminal program found; run the sign-in command manually',

  /* ── 项目（P-309） ─────────────────────────────────── */
  全部运行: 'All runs',
  默认项目: 'Default project',
  未归属项目: 'No project',
  '当前舞台显示的是「{runProject}」的运行，不属于所选项目「{project}」。':
    'The stage shows a run from “{runProject}”, which does not belong to the selected project “{project}”.',
  项目名称不能为空: 'Project name cannot be empty',
  未标注: 'Untyped',
  '（已归档）': ' (archived)',
  项目: 'Project',
  新建项目: 'New project',
  编辑项目: 'Edit project',
  编辑当前项目: 'Edit current project',
  当前项目: 'Current project',
  设为当前项目: 'Set as current project',
  '展开 {name}': 'Expand {name}',
  '折叠 {name}': 'Collapse {name}',
  '已归档：历史仍可查，但不能发起新运行。': 'Archived: history stays readable, but new runs are blocked.',
  '项目之间不共享文件与历史。': 'Projects do not share files or history.',
  '给这个项目一个独立的项目目录和默认执行者。':
    'Give this project its own project directory and default harnesses.',
  项目文件范围: 'Project file scope',
  '默认 Harness': 'Default harnesses',
  默认协作模式: 'Default mode',
  备注: 'Note',
  归档项目: 'Archive project',
  取消归档: 'Unarchive',
  导出项目: 'Export project',
  项目已保存: 'Project saved',
  项目已归档: 'Project archived',
  项目已恢复: 'Project restored',
  '项目：{name}': 'Project: {name}',
  '运行：{id}': 'Run: {id}',

  /* ── 共享工作空间（P-308） ─────────────────────────── */

  任务状态: 'Task status',
  文件: 'Files',
  'Agent 成果': 'Agent outputs',
  知识: 'Knowledge',
  刷新: 'Refresh',
  冻结快照: 'Freeze snapshot',
  '已冻结 · {time}': 'Frozen · {time}',
  '实时视图（运行未结束）': 'Live view (run still active)',
  '{done}/{total} 个任务完成 · {files} 个文件 · {knowledge} 条知识':
    '{done}/{total} tasks completed · {files} files · {knowledge} knowledge entries',
  '尝试 {n} 次': '{n} attempts',
  '还没有任务记录。': 'No task records yet.',
  '还没有登记到文件。': 'No files registered yet.',
  '还没有成果归属。': 'No outputs attributed yet.',
  '这次运行没有沉淀知识条目。': 'This run produced no knowledge entries.',
  '黑板：{n} 条 · {chars} 字': 'Board: {n} entries · {chars} chars',
  '这次运行没有黑板记录。': 'This run has no board record.',
  归档: 'Archive',
  已冻结快照: 'Snapshot frozen',
  这份快照之前已经冻结: 'This snapshot was already frozen',
  '{tasks} 个任务 · {files} 个文件': '{tasks} tasks · {files} files',
  未分配: 'Unassigned',

  /* ── 导出（P-307） ─────────────────────────────────── */
  导出: 'Export',
  'Markdown 报告': 'Markdown report',
  'JSON 结构化数据': 'Structured JSON',
  完整任务记录: 'Full run record',
  输入材料引用: 'Input references',
  生成附件打包: 'Bundle generated files',
  知识条目: 'Knowledge entries',
  导出目录: 'Export folder',
  '文本会脱敏；明显是凭据的文件不会打包。同名文件不会被覆盖。':
    'Text is redacted; obvious credential files are skipped. Existing files are never overwritten.',
  开始导出: 'Start export',
  '至少选择要导出的内容。': 'Choose at least one thing to export.',
  '正在打包…': 'Packaging…',
  '已导出：{path}（{size}）': 'Exported: {path} ({size})',
  导出完成: 'Export complete',

  /* ── 统计（P-310） ─────────────────────────────────── */
  'Agent 统计': 'Agent stats',
  统计: 'Stats',
  /* ── Harness 评分卡（批次 1，只读展示） ─────────────── */
  'Harness 评分卡': 'Harness scorecard',
  任务类型: 'Task type',
  角色: 'Role',
  全部角色: 'All roles',
  执行角色: 'Maker',
  复核角色: 'Checker',
  验证角色: 'Verifier',
  汇总角色: 'Synthesizer',
  全部模式: 'All modes',
  关闭解释: 'Close explanation',
  解释: 'Explain',
  '95% CI': '95% CI',
  '样本 n / 有效': 'Samples n / effective',
  评分展示已关闭: 'Score display is disabled',
  '暂无数据（样本不足）': 'No data yet (insufficient samples)',
  较稳定: 'Stable',
  初步: 'Preliminary',
  需人工: 'Needs human',
  预算截断: 'Budget truncated',
  '环境/额度排除': 'Env/quota excluded',
  完成可靠性: 'Reliability',
  产出质量: 'Quality',
  效率: 'Efficiency',
  稳定性: 'Stability',
  协作行为: 'Collaboration',
  近期趋势: 'Recent trend',
  维度: 'Dimension',
  权重: 'Weight',
  得分: 'Score',
  先验: 'Prior',
  先验权重: 'Prior weight',
  实证权重: 'Empirical weight',
  缺失维度: 'Missing dimensions',
  被拒原因: 'Rejection reasons',
  '正在加载评分卡…': 'Loading scorecard…',
  '正在加载解释…': 'Loading explanation…',
  '下界 未知': 'Lower bound unknown',
  '下界 {lower} · 区间 {lower}–{upper}': 'Lower {lower} · range {lower}–{upper}',
  '样本 {n} · 有效 {eff}': 'Samples {n} · effective {eff}',
  '维度覆盖率 {p}': 'Dimension coverage {p}',
  '回退自 {bucket}': 'Fallback from {bucket}',
  '{harness} 评分解释': '{harness} score explanation',
  '策略版本 {v} · 桶 {bucket}{fallback} · 综合 {score}（{lower}–{upper}）· {confidence}':
    'Policy {v} · bucket {bucket}{fallback} · overall {score} ({lower}–{upper}) · {confidence}',
  '样本摘要（仅 id/结果/时间）': 'Sample summary (ids/result/time only)',
  '样本摘要：暂无数据（样本不足）': 'Sample summary: no data yet (insufficient samples)',
  '被拒/淘汰原因：暂无（当前批次未采集派活审计）。':
    'Rejection/elimination reasons: none (assignment audit is not collected in this batch).',
  '诚实口径：未知不估算、小样本仅参考；评分展示默认开启且不影响派活（assignInfluence=off）。关闭入口：PATCH /api/settings（empiricalScoring.enabled=false）；聚合账本只存本机计数、不含正文，重置聚合账本留待后续批次。':
    'Honest scoring: unknown is never estimated and small samples are reference-only; score display is on by default and does not affect assignment (assignInfluence=off). To disable it, PATCH /api/settings (empiricalScoring.enabled=false); the aggregate ledger stores local counts only, never content, and resetting it is deferred to a later batch.',
  '评分展示已关闭（设置 → empiricalScoring）。': 'Score display is disabled (Settings → empiricalScoring).',
  '数据来源：聚合账本（本机长期计数）。': 'Source: aggregate ledger (long-term local counts).',
  '数据来源：历史运行派生（仅保留最近记录，更早样本请依赖聚合账本）。':
    'Source: derived from run history (recent records only; rely on the aggregate ledger for older samples).',
  '评分仅作只读展示，不影响派活（assignInfluence=off）；未知维度不估算，小样本仅参考。':
    'Scores are display-only and do not affect assignment (assignInfluence=off); unknown dimensions are not estimated and small samples are reference-only.',
  '评分展示已关闭；可在设置中重新开启。': 'Score display is off; re-enable it in Settings.',
  '样本不足，仅参考': 'Insufficient samples; reference only',
  质量覆盖不完整: 'Quality coverage incomplete',
  暂无独立复核记录: 'No independent review records yet',
  暂无耗时观测: 'No duration observations yet',
  '成本未知，仅用耗时': 'Cost unknown; duration only',
  暂无协作行为观测: 'No collaboration observations yet',
  '版本已变，历史折扣': 'Harness version changed; history discounted',
  试运行已排除: 'Trials excluded',
  '试运行已排除 {n} 次，不计入正式评分。': 'Trials excluded: {n} (not counted in formal scores).',
  '预算截断 {n} 项未计为 Harness 失败。': '{n} budget-truncated item(s) not counted as harness failures.',
  '环境/额度事件 {n} 次未计入失败分母。': '{n} environment/quota event(s) excluded from failure denominator.',
  '用户取消 {n} 项未计入完成率分母。': '{n} user-cancelled item(s) excluded from completion denominator.',
  'BLOCKED（上游失败连带）{n} 项未计为自身失败。':
    '{n} BLOCKED (upstream failure) item(s) not counted as own failures.',
  '未复核 {n} 项，未计入复核通过率。': '{n} unreviewed item(s) excluded from review pass rate.',
  '旧记录 {n} 条缺少新字段，按未知/未标注处理。':
    '{n} legacy record(s) missing new fields treated as unknown/untyped.',
  '聚合账本为全局共享，按项目查看时改用历史运行派生。':
    'The aggregate ledger is global; project-scoped views derive from run history.',
  '聚合账本为空或版本不匹配。': 'The aggregate ledger is empty or its version does not match.',
  '试运行 {n} 次单独列示，不参与正式评分。':
    '{n} trial(s) listed separately and excluded from formal scores.',
  '当前批次未采集派活淘汰原因（assignmentAudit），被拒原因列表为空。':
    'Assignment audit (assignmentAudit) is not collected in this batch, so rejection reasons are empty.',
  '历史记录读取不完整（{reason}），本次只统计可读到的运行。':
    'History could not be read in full ({reason}); only readable runs were counted.',
  '聚合账本落后于最近运行，已改用历史运行派生。':
    'The aggregate ledger is behind recent runs; falling back to run history.',
  '聚合账本落后于最近运行，结果可能不完整。':
    'The aggregate ledger is behind recent runs; results may be incomplete.',
  '样本已超出历史保留范围，分数来自聚合账本。':
    'Samples exceed history retention; scores come from the aggregate ledger.',
  /* ── 审计（A-410） ─────────────────────────────────── */
  统计与审计: 'Stats and audit',
  审计: 'Audit',
  全部类型: 'All types',
  协作类型: 'Collaboration type',
  没有这种类型的会话: 'No sessions of this type',
  /* ── 同一话题的多轮对话 ─────────────────────────────── */
  同一话题的此前对话: 'Earlier turns in this topic',
  '第 {n} 轮对话': 'Turn {n}',
  '{n} 轮对话': '{n} turns',
  你: 'You',
  汇总结论: 'Summary',
  协作结果: 'Collaboration result',
  点击展开: 'Click to expand',
  '…（这里只显示前 {n} 字符，完整内容在那一轮的记录里）':
    '… (showing only the first {n} characters; the full content is in that turn’s record)',
  '这一轮还在运行。': 'This turn is still running.',
  '继续第 {n} 轮对话': 'Continue to turn {n}',
  '发送后会接着这个话题聊，不会新开话题；要换话题请点左侧「新建会话」。':
    'Sending continues this topic instead of starting a new one; to switch topics click "New session" in the sidebar.',
  正在思考: 'Thinking',
  '正在思考…': 'Thinking…',
  已思考: 'Thought',
  工具调用: 'Tool calls',
  预算: 'Budget',
  权限: 'Permissions',
  异常: 'Errors',
  恢复: 'Recovery',
  今天: 'Today',
  关键词: 'Keyword',
  在已脱敏的字段里找: 'Search redacted fields',
  '审计只记摘要：指令正文、输出内容与命令行参数都不落盘，路径按家目录与工作目录做了掩码。':
    'Audit stores summaries only: instructions, outputs and command arguments never reach disk, and paths are masked against your home folder and working directories.',
  加载更多: 'Load more',
  '导出 jsonl': 'Export jsonl',
  '正在读取审计…': 'Reading the audit log…',
  '所选范围内还没有审计记录。': 'No audit records in this range yet.',
  '扫描 {n} 行': 'Scanned {n} lines',
  '跳过 {n} 行无法解析': 'Skipped {n} unreadable lines',
  '{n} 个审计文件整份读不了': '{n} audit file(s) could not be read at all',
  '自上次翻页以来审计文件有变化，重新打开面板可从头读':
    'Audit files changed since the last page; reopen the panel to read from the start',
  '审计当前不可写：{msg}': 'Audit is not writable right now: {msg}',
  '审计写入曾失败：{msg}': 'Audit writes failed earlier: {msg}',
  '已到扫描上限，收窄时间范围能看到更早的记录':
    'Hit the scan limit; narrow the time range to reach older records',
  '（已截断）': '(trimmed)',
  '导出失败：{msg}': 'Export failed: {msg}',
  '已导出 {n} 条': 'Exported {n} records',
  '已导出 {n} 条（触到上限，不是全量）': 'Exported {n} records (hit the limit; this is not the full set)',
  '导出失败，检查本地服务是否还在运行': 'Export failed; check whether the local service is still running',
  成功: 'OK',
  跳过: 'Skipped',
  运行创建: 'Run created',
  沙箱结论: 'Sandbox decision',
  状态变化: 'State change',
  运行结束: 'Run ended',
  启动: 'Started',
  结束: 'Finished',
  重试换人: 'Retried with another harness',
  预算快照: 'Budget snapshot',
  预算超限: 'Budget exceeded',
  权限变更: 'Permission change',
  出错: 'Error',
  中断未收尾: 'Interrupted without cleanup',
  恢复续跑: 'Recovered',
  Agent: 'Agent',
  时间范围: 'Time range',
  '近 7 天': 'Last 7 days',
  '近 30 天': 'Last 30 days',
  '近 90 天': 'Last 90 days',
  全部: 'All',
  运行次数: 'Runs',
  任务成功率: 'Task success rate',
  平均单步耗时: 'Avg step duration',
  超时比例: 'Timeout rate',
  任务重试: 'Task retries',
  复核通过率: 'Review pass rate',
  'Token 用量': 'Token usage',
  费用: 'Cost',
  未知: 'Unknown',
  '暂无运行回报 Token 用量': 'No run reported token usage yet',
  暂无运行回报费用: 'No run reported cost yet',
  '{n}/{total} 次运行有回报': '{n}/{total} runs reported',
  '按 Harness 比较': 'Compare harnesses',
  成功率: 'Success rate',
  平均耗时: 'Avg duration',
  超时次数: 'Timeouts',
  复核: 'Reviews',
  按任务类型: 'By task type',
  重试: 'Retries',
  '数据来源：{note}': 'Source: {note}',
  '数据来源：统计覆盖磁盘上保留的历史运行（保留上限 {retentionRuns} 条，本次读到 {scanned} 条，落在所选范围内 {selected} 条）；更早的记录按保留策略已清理，不参与统计。':
    'Source: covers the runs kept on disk by the retention policy (limit {retentionRuns}, {scanned} read now, {selected} in the selected range); older records were pruned and are not included.',
  '数据来源：历史记录读取不完整（{reason}），本次只统计了可读到的运行；结论可能不完整。':
    'Source: history could not be read in full ({reason}); only readable runs were counted, so the result may be incomplete.',
  索引格式无法识别: 'Index format not recognized',
  '有 {missing} 条记录文件丢失': '{missing} record files are missing',
  '跳过 {skipped} 条损坏记录': 'Skipped {skipped} corrupt records',
  历史记录读取失败: 'Failed to read history',
  读取失败: 'read failed',
  '所选范围内没有运行记录，暂时无法统计。': 'No runs in the selected range; stats are unavailable.',
  '{from} 至 {to}': '{from} to {to}',
  '正在统计…': 'Crunching numbers…',

  /* ── 质量检查（O-208）与自检（O-204） ───────────────── */
  '质量：{verdict}': 'Quality: {verdict}',
  有问题: 'problems found',
  需要留意: 'worth a look',
  规则检查发现需要修正的问题: 'Rule checks found issues to fix',
  规则检查发现需要留意的地方: 'Rule checks found things worth a look',
  '这次检查没有记下具体原因。': 'This check recorded no details.',
  '模型评审：{verdict}{score}': 'Model review: {verdict}{score}',
  '模型评审：未做（结论只由规则决定）': 'Model review: not run (the verdict comes from rules only)',
  已评分: 'scored',
  '（未给分）': '(no score)',
  '，{score} 分': ', {score} points',
  已通过确定性检查: 'Deterministic checks passed',
  部分未验证: 'Partially unverified',
  存在待处理问题: 'Issues to address',
  未完成复核: 'Review not completed',
  已通过独立复核: 'Independent review passed',
  '模型评审：已提供评审意见': 'Model review: comments provided',
  '覆盖用户要求：是': 'Covers user request: yes',
  '覆盖用户要求：否': 'Covers user request: no',
  '矛盾点：{items}': 'Contradictions: {items}',
  '可执行建议：{text}': 'Actionable advice: {text}',
  '其他观察：{text}': 'Other notes: {text}',
  '任务 {taskId} 的依赖尚未全部完成：{deps}': 'Task {taskId} dependencies are not all complete: {deps}',
  '任务 {taskId} 声明的产出文件不存在：{file}': 'Task {taskId} declared output file does not exist: {file}',
  '任务 {taskId} 的产出文件不可读：{file}（{reason}）':
    'Task {taskId} output file is unreadable: {file} ({reason})',
  '任务 {taskId} 的产出路径不安全（{reason}）': 'Task {taskId} output path is unsafe ({reason})',
  '有 {count} 条无效引用：{refs}': '{count} invalid citations: {refs}',
  无法读取: 'unreadable',
  文件不存在: 'file is missing',
  不是普通文件: 'not a regular file',
  文件过大: 'file is too large',
  检查超时: 'check timed out',
  路径不安全: 'unsafe path',
  路径越出工作目录: 'path escapes the working directory',
  '正在运行自检（会真实调用一次模型）…': 'Running self-check (this really invokes a model once)…',
  自检完成: 'Self-check finished',
  // 身份标识：技术缩写在任何语言下都写成同一个样子。
  'SHA-256': 'SHA-256',

  /* ── 零散文案：凭据、历史筛选、任务图、预算 ─────────── */
  '{model} · 凭据不一致': '{model} · credentials do not match',
  全部时间: 'All time',
  '{n} 个任务': '{n} tasks',
  '这一项没有数据，无法判断是否超限': 'No data for this item, so the limit cannot be checked',
  '继续（放宽一倍）': 'Continue (double the limit)',

  /* ── 工作流编辑器（A-404） ─────────────────────────── */
  工作流: 'Workflows',
  主要区域: 'Main areas',
  会话: 'Chat',
  触发器: 'Triggers',
  '按间隔自动跑。桌面端在跑的时候才生效。': 'Runs on an interval. Only while the desktop app is running.',
  '监听路径变化，去抖后跑一次。': 'Runs once after watched paths change, debounced.',
  '外部系统调用 /fire 时跑，可设口令。':
    'Runs when an external system calls /fire. A secret can be required.',
  '不自动跑，只在点「立即触发」时执行。': 'Never runs automatically; only when you press Run now.',
  '还没有触发器。点右上角的加号建一条：选一个模板，定下什么时候跑。':
    'No triggers yet. Use the plus button to pick a template and say when it should run.',
  '每 {span}': 'Every {span}',
  '今天 {clock}': 'Today {clock}',
  已触发: 'Triggered',
  '{n} 小时': '{n} hours',
  '{n} 分钟': '{n} minutes',
  '（还没有模板，先去工作流里建一份）': '(No templates yet. Create one under Workflows first.)',
  触发器需要一个名字: 'The trigger needs a name',
  先选一个工作流模板: 'Pick a workflow template first',
  '这次没有启动：{reason}': 'Not started: {reason}',
  '已启动运行 {id}': 'Started run {id}',
  那次运行已经结束了: 'That run has already finished',
  已请求停止: 'Stop requested',
  开关: 'State',
  已启用: 'Enabled',
  已停用: 'Disabled',
  调度: 'Scheduler',
  上次: 'Last run',
  还没跑过: 'Never run',
  原因: 'Reason',
  注意: 'Note',
  '模板已不存在，触发会被拒绝': 'The template is gone; firing will be refused',
  '执行者已卸载：{list}': 'Executors no longer installed: {list}',
  最近失败: 'Recent failures',
  未挂起: 'Not armed',
  进行中: 'Running',
  失败: 'Failed',
  超时: 'Timed out',
  已停止: 'Stopped',
  未启动: 'Skipped',
  参数: 'Parameters',
  '会话（⌘1）': 'Sessions (⌘1)',
  '工作流（⌘2）': 'Workflows (⌘2)',
  '触发器（⌘3）': 'Triggers (⌘3)',
  '还没有模板。点右上角的加号从一张空白画布开始。':
    'No templates yet. Use the plus button to start from an empty canvas.',
  新建触发器: 'New trigger',
  '定时、文件变化或外部事件，自动跑一条模板。':
    'Run a template on a schedule, on file changes, or from an external event.',
  立即触发: 'Run now',
  停止最近一次: 'Stop last run',
  名称: 'Name',
  触发方式: 'Trigger',
  定时: 'Schedule',
  文件变化: 'File change',
  外部事件: 'External event',
  仅手动: 'Manual only',
  每多少秒: 'Every (seconds)',
  '最小 60 秒。桌面端在跑的时候才生效。': 'Minimum 60 seconds. Only active while the desktop app is running.',
  监听路径: 'Paths to watch',
  '一行一个：src/、package.json（相对工作目录）':
    'One per line: src/, package.json (relative to the working directory)',
  '去抖（秒）': 'Debounce (seconds)',
  '相对路径按工作目录解析；默认递归子目录。':
    'Relative paths resolve against the working directory; subdirectories are included by default.',
  递归监听子目录: 'Watch subfolders recursively',
  '已设置口令；留空表示保持不变。': 'A secret is set; leave blank to keep it.',
  '保存后会清除口令。': 'The secret will be cleared when you save.',
  保存后会清除口令: 'The secret will be cleared when you save',
  '还没有设置口令。': 'No secret set.',
  清除已设置的口令: 'Clear the saved secret',
  留空表示保持不变: 'Leave blank to keep the current secret',
  '有未保存修改：先保存，再测试或触发。': 'Unsaved changes: save first, then test or fire.',
  '口令（可选）': 'Secret (optional)',
  '设了之后，外部调用要带 x-icolink-trigger-secret 头。它不是权限边界。':
    'When set, external calls must send x-icolink-trigger-secret. It is not a permission boundary.',
  '一行一个：target=登录模块': 'One per line: target=login module',
  '模板里 {{参数名}} 用这些值替换。只有纯文本。':
    'These values replace {{name}} in the template. Plain text only.',
  '最小间隔（秒）': 'Min interval (seconds)',
  每小时上限: 'Max per hour',
  '0 表示用全局设置。只能比全局更严。': '0 uses the global setting. Values can only be stricter.',
  启用: 'Enabled',
  放弃改动: 'Revert',
  '选中左边的触发器，这里显示它上一次跑得怎么样。':
    'Pick a trigger on the left to see how its last run went.',
  返回会话: 'Back to sessions',
  '例如：每半小时巡检': 'e.g. Half-hourly check',
  继续执行: 'Continue',
  忽略: 'Ignore',
  '上一次运行被打断：已完成 {reuse} 个节点，还有 {rest} 个没跑完。':
    'The last run was interrupted: {reuse} nodes finished, {rest} left.',
  '有 {n} 次运行被打断，可以接着执行。': '{n} runs were interrupted and can be continued.',
  '没有需要继续的部分。': 'Nothing left to continue.',
  '已恢复为运行 {id}。': 'Resumed as run {id}.',
  '可安全重跑（崩溃恢复时自动重试）': 'Safe to re-run (retried automatically after a crash)',
  '只读或天然幂等的步骤才勾。没勾的步骤在中断后需要人确认。':
    'Only tick read-only or naturally idempotent steps. Un-ticked steps need confirmation after an interruption.',
  等待: 'Waiting',
  执行中: 'Running',
  未执行: 'Not run',
  已跳过: 'Skipped',
  包含: 'contains',
  不包含: 'does not contain',
  等于: 'equals',
  匹配: 'matches',
  验证: 'Verify',
  条件: 'Condition',
  文件输入: 'File input',
  文件产出: 'File output',
  '交给一个 Harness 执行': 'Run on a harness',
  '对上游任务做独立复核，不通过就打回重做':
    'Independently review the upstream task and send it back if it fails',
  '看上游任务的输出，决定走「成立」还是「不成立」那一侧':
    'Inspect the upstream output and choose the true or false side',
  把已有文件交给下游任务读: 'Give existing files to downstream tasks',
  要求上游任务交付这些文件: 'Require the upstream task to deliver these files',
  '连到「成立」一侧': 'Connect to the "true" side',
  '连到「不成立」一侧': 'Connect to the "false" side',
  成立: 'True',
  不成立: 'False',
  '画布是空的：先添加一个任务节点': 'The canvas is empty: add a task node first',
  节点不存在: 'Node does not exist',
  不能连到自己: 'A node cannot connect to itself',
  这条边已经存在: 'This connection already exists',
  这条边会让流程成环: 'This connection would create a cycle',
  这个节点已经属于另一个条件分支: 'This node already belongs to another conditional branch',
  '{kind}不能作为起点': '{kind} cannot be the source',
  '{kind}没有入口': '{kind} has no input',
  文件输入只能连到任务或子工作流节点: 'File inputs can only connect to task or subflow nodes',
  '{kind}只能由任务节点连入': 'Only a task node can connect into {kind}',
  汇合只能连到任务节点: 'A join can only connect to a task node',
  子工作流只能由任务或文件输入连入: 'A subflow can only be connected from a task or file input',
  子工作流只能连到任务节点: 'A subflow can only connect to a task node',
  '「{label}」 依赖的 {dep} 不存在': '"{label}" depends on {dep}, which does not exist',
  '「{label}」 连到了自己': '"{label}" connects to itself',
  '「{label}」 还没有写任务说明': '"{label}" has no task instructions yet',
  '「{label}」 的分支来源不是条件节点': '"{label}" has a branch source that is not a condition node',
  '「{label}」 没有连到条件节点': '"{label}" is not connected to a condition node',
  '「{label}」 同时依赖汇合与其它节点：汇合策略只能作用于它收拢的分支':
    '"{label}" depends on a join and other nodes at once; a join policy can only apply to the branches it gathers',
  '「{label}」 只能连一个上游任务': '"{label}" can only depend on one upstream task',
  '「{label}」 的上游必须是任务节点': '"{label}" must depend on a task node',
  '「{label}」 还没填要匹配的内容': '"{label}" has no value to match yet',
  '「{label}」 还没有连出分支': '"{label}" has no outgoing branch yet',
  '「{label}」 必须且只能连一个任务': '"{label}" must depend on exactly one task',
  '「{label}」 还没选验证者': '"{label}" has no verifier selected yet',
  '「{label}」 不能有上游': '"{label}" cannot have upstream dependencies',
  '「{label}」 还没填文件': '"{label}" has no files yet',
  '「{label}」 没有连到任务': '"{label}" is not connected to a task',
  '「{label}」 还没有连到任务': '"{label}" is not connected to a task yet',
  '「{label}」 只能连到任务节点': '"{label}" can only connect to a task node',
  '子工作流「{label}」 还没有选择要引用的模板': 'Subflow "{label}" has no template selected yet',
  '「{label}」 的上游只能是任务或文件输入节点': '"{label}" can only depend on a task or file input node',
  '子工作流「{label}」 还没有连到任务': 'Subflow "{label}" is not connected to a task yet',
  '子工作流「{label}」 只能连到任务节点': 'Subflow "{label}" can only connect to a task node',
  '「{label}」 至少要连两个上游任务': '"{label}" needs at least two upstream tasks',
  '「{label}」 的成功数量要落在 1..{max}': '"{label}" success count must be within 1..{max}',
  '流程成环：{path}': 'Cycle detected: {path}',
  '节点 id 重复：{id}': 'Duplicate node id: {id}',
  '{id} 没有标题': '{id} has no title',
  工作流模板: 'Workflow templates',
  工作流画布: 'Workflow canvas',
  '添加一个任务节点开始，或者从左侧选择一份模板。':
    'Add a task node to start, or pick a template on the left.',
  节点配置: 'Node settings',
  定位失败节点: 'Locate failed node',
  存为模板: 'Save as template',
  存为工作流模板: 'Save as workflow template',
  '保存的是这次运行的任务图，不含运行状态与产出。':
    "Saves this run's task graph without run state or outputs.",
  '保存后可以在顶部「工作流」里打开、连线、加条件与验证节点。':
    'After saving, open it under "Workflows" to wire nodes, add conditions and verification.',
  '运行 {id} 的流程': 'Workflow from run {id}',
  '已保存为模板「{name}」，可在顶部「工作流」里打开。':
    'Saved as template "{name}". Open it under "Workflows".',
  重跑选中节点: 'Re-run selected node',
  模板: 'Templates',
  新建: 'New',
  删除: 'Delete',
  运行: 'Run',
  自动布局: 'Auto layout',
  适应: 'Fit',
  网格: 'Grid',
  网格步长: 'Grid step',
  '网格步长（吸附与背景点阵）': 'Grid step (snapping and canvas dots)',
  放大: 'Zoom in',
  缩小: 'Zoom out',
  未保存: 'Unsaved',
  有未保存的修改: 'Unsaved changes',
  '切换语言会重新加载界面，当前视图未保存的修改会丢失。':
    'Changing the language reloads the interface; unsaved changes in the current view will be lost.',
  确认操作: 'Confirm',
  撤销共享: 'Revoke share',
  '正在使用它的运行会被取消；已经产生的产物不会回滚。':
    'Runs using it will be cancelled; artifacts already produced are not rolled back.',
  '删除 MCP 客户端': 'Delete MCP client',
  '该客户端的 MCP 连接会立即失去权限；已经发生的调用记录不受影响。':
    "This client's MCP connection loses access immediately; past calls are unaffected.",
  删除客户端: 'Delete client',
  以完全访问运行: 'Run with full access',
  '本次任务将以完全访问运行。': 'This run will use full access.',
  'Harness 可以读写工作目录之外的任何文件，等于把这台机器的文件权限交给模型；只对这一次运行生效。':
    "Harnesses can read and write any file outside the working directory, effectively handing this machine's file permissions to the model; applies only to this run.",
  仍然运行: 'Run anyway',
  '下游会重新执行，可能重复写入文件；已完成的上游会直接复用。':
    'Downstream tasks run again and may write the same files twice; completed upstream tasks are reused as-is.',
  删除模板: 'Delete template',
  '模板删除后不可恢复；已有的运行记录与产物会保留。':
    'Deleting a template cannot be undone; existing run records and artifacts are kept.',
  删除选中的节点: 'Delete selected nodes',
  '删除选中的 {n} 个节点？': 'Delete the {n} selected nodes?',
  '与它们相连的线会一起删除；产物与运行记录不会回滚。':
    'Their edges are removed too; artifacts and run records are not rolled back.',
  '删除 {n} 个节点': 'Delete {n} nodes',
  删除触发器: 'Delete trigger',
  '删除后不再监听；已经产生的运行记录会保留。':
    'It stops watching immediately; existing run records are kept.',
  继续中断的运行: 'Resume interrupted run',
  '「{id}」在中断时正在执行。': '"{id}" was running when interrupted.',
  '重跑可能重复写入文件；不能确定写盘结果时，先检查产物再继续。':
    'Rerunning may write the same files twice; if the write result is unknown, inspect the artifacts first.',
  继续运行: 'Resume run',
  忽略这次恢复: 'Ignore this recovery',
  '忽略这次恢复？': 'Ignore this recovery?',
  '运行会保持失败记录，已经产生的产物不会回滚。':
    'The run stays marked failed and artifacts already produced are not rolled back.',
  忽略恢复: 'Ignore recovery',
  '{label}「{name}」以及它下游的所有节点？': '{label} "{name}" and every downstream node?',
  '删除客户端 {id}？': 'Delete client {id}?',
  '删除模板「{name}」？': 'Delete template "{name}"?',
  '删除节点「{name}」？': 'Delete node "{name}"?',
  '删除触发器「{name}」？': 'Delete trigger "{name}"?',
  '撤销对「{name}」的共享？': 'Revoke the share with "{name}"?',
  其中待人工: 'need your attention',
  保存并继续: 'Save and continue',
  '已保存当前修改，正在测试': 'Saved your changes; testing now',
  '已保存当前修改，正在触发': 'Saved your changes; triggering now',
  '当前修改还没保存，切换会丢失。': 'Your changes are not saved yet; switching will discard them.',
  '当前修改还没保存，使用示例会丢失。': 'Your changes are not saved yet; using an example will discard them.',
  '当前修改还没保存，清空会丢失。': 'Your changes are not saved yet; clearing will discard them.',
  '当前修改还没保存，新建会丢失。': 'Your changes are not saved yet; creating a new one will discard them.',
  '当前改动还没保存，切换会丢失。': 'Your changes are not saved yet; switching will discard them.',
  '当前改动还没保存，新建会丢失。': 'Your changes are not saved yet; creating a new one will discard them.',
  '离开后这些修改会丢失。': 'These changes will be lost if you leave.',
  保存并离开: 'Save and leave',
  放弃修改: 'Discard changes',
  '你修改了工作流画布或设置，离开后这些修改会丢失。':
    'You changed the workflow canvas or settings; leaving will discard them.',
  '你修改了触发器配置，离开后这些修改会丢失。': 'You changed this trigger; leaving will discard the changes.',
  '已保存当前修改，正在启动': 'Saved your changes, starting now',
  '（未检测到）': ' (not detected)',
  '任务 1': 'Task 1',
  未命名工作流: 'Untitled workflow',
  '{n} 个节点': '{n} nodes',
  '上游输出{op}「{value}」时走成立一侧': 'Takes the "true" side when the upstream output {op} "{value}"',
  还没有填写文件: 'No files yet',
  '「{label}」 的验证者不能与上游任务使用同一个 Harness：独立复核不允许自我审查':
    'The verifier for "{label}" cannot use the same harness as the upstream task: independent review cannot be self-review',
  '由 {who} 复核，最多改 {n} 版': 'Reviewed by {who}, up to {n} revisions',
  还没有任务说明: 'No task instructions yet',
  自动分配: 'Auto-assigned',
  '依赖 {n}': '{n} deps',
  入口: 'Input',
  从入口拖到另一个节点: 'Drag from this port to another node',
  连线: 'Connection',
  '删除这条连线不会删除节点。': 'Deleting this connection does not delete the nodes.',
  删除连线: 'Delete connection',
  '不指定（自动分配）': 'Unspecified (auto-assign)',
  标题: 'Title',
  任务说明: 'Task instructions',
  '这是执行者真正看到的指令。可以用 {{参数名}} 引用启动参数。':
    'This is the instruction the executor actually sees. Use {{name}} to reference run parameters.',
  判断方式: 'Comparison',
  匹配内容: 'Match value',
  要匹配的文字: 'Text to match',
  '只看上游任务的输出文本，不读文件。': 'Only the upstream task output text is compared; files are not read.',
  '检查的任务：{name}': 'Checks task: {name}',
  '还没有连接上游任务：从上游任务拉一条线到这个节点。':
    'No upstream task yet: drag a line from a task into this node.',
  '一行一个，相对工作目录。': 'One per line, relative to the working directory.',
  验证者: 'Verifier',
  '验证者最好不是执行者本人。': 'The verifier should be someone other than the executor.',
  最多尝试次数: 'Max attempts',
  '含第一次。失败后换备用执行者再试。': 'Includes the first try. Retries use the fallback executor.',
  备用执行者: 'Fallback executor',
  最多返工次数: 'Max revisions',
  复核返工次数: 'Max review revisions',
  '0 表示不改，直接接受第一次结果。': '0 means accept the first result without revisions.',
  必须产出的文件: 'Required outputs',
  '一行一个。留空表示不约定文件名。': 'One per line. Leave empty to leave filenames open.',
  需要读取的文件: 'Input files',
  '会写进任务说明；文件节点的清单也会自动并进来。':
    'Written into the task instructions; file nodes are merged in automatically.',
  '条件分支：走「{side}」一侧（条件节点「{name}」）。':
    'Conditional branch: takes the "{side}" side (condition node "{name}").',
  '这个任务带有直接执行条件（{ref} {op}「{value}」）。':
    'This task has a direct condition ({ref} {op} "{value}").',
  删除节点: 'Delete node',
  模板设置: 'Template settings',
  新建模板: 'New template',
  整体目标: 'Overall goal',
  '任务说明之外的整体背景，会交给每个执行者对齐方向。':
    'Background beyond the task instructions, shared with every executor for alignment.',
  执行默认值: 'Run defaults',
  '模板启动时默认用这些；运行时可以临时改。':
    'Used by default when the template runs; can be overridden per run.',
  预算用尽时: 'When the budget runs out',
  等授权: 'Wait for approval',
  降级继续: 'Degrade and continue',
  '最长运行（分钟）': 'Max runtime (minutes)',
  '0 表示用全局设置。': '0 means use the global setting.',
  启动参数: 'Run parameters',
  必填: 'Required',
  默认值: 'Default',
  删除参数: 'Delete parameter',
  '可选值（逗号分隔）': 'Options (comma separated)',
  添加参数: 'Add parameter',
  '保存后，带任务图的模板会按「主管模式」的现成图执行：不再请模型重新拆解。':
    'Once saved, a template with a task graph runs the graph as-is (lead mode): the model is not asked to re-plan.',
  未运行: 'Not run',
  保存后才能运行: 'Save before running',
  '{n} 个节点未成功': '{n} nodes did not succeed',
  '这次运行没有失败的节点。': 'This run has no failed nodes.',
  '这个节点没有对应的任务，不能单独重跑。': 'This node has no matching task and cannot be re-run alone.',
  重跑被验证的任务: 'Re-run the verified task',
  重跑节点: 'Re-run node',
  模板需要一个名字: 'The template needs a name',
  已保存: 'Saved',
  运行参数: 'Run parameters',
  '这些值会替换模板里的 {{参数名}}。': 'These values replace {{name}} placeholders in the template.',
  开始运行: 'Start run',
  已删除: 'Deleted',

  /* ── 隔离与权限（C02） ─────────────────────────────── */
  隔离与权限: 'Isolation & permissions',
  '沙箱是操作系统级的执行约束，不是 icolink 自己模拟的「只读」。能力由本机探测决定：Linux 用 bwrap，macOS 用 sandbox-exec，Windows 没有系统级机制。':
    'The sandbox is an OS-level execution constraint, not a read-only mode simulated by icolink. What is available is probed on this machine: bwrap on Linux, sandbox-exec on macOS, and no system-level mechanism on Windows.',
  运行隔离: 'Run isolation',
  '关闭（不隔离）': 'Off (no isolation)',
  优先使用沙箱: 'Prefer sandbox',
  强制使用沙箱: 'Require sandbox',
  '「强制」在本机没有可用机制时拒绝启动，不会退回未隔离运行。':
    '"Require" refuses to start when no mechanism is available, instead of silently running unsandboxed.',
  沙箱内网络: 'Network in sandbox',
  允许联网: 'Allow network access',
  禁止联网: 'Block network access',
  '关闭后沙箱内进程不能联网；不启用沙箱时这一项不起作用。':
    'When off, sandboxed processes cannot reach the network; this has no effect while the sandbox is off.',
  '本机没有可用的沙箱机制：{reason} 选择「强制」会拒绝启动。':
    'No usable sandbox mechanism on this machine: {reason} Choosing "Require" will refuse to start.',
  未探测到原因: 'No reason reported',
  读取受限: 'reads restricted',
  读取范围: 'Read scope',
  '选择：关闭。实际：不隔离（网络不受限）。': 'Selected: off. Actual: no isolation (network unrestricted).',
  '本机没有可用的沙箱机制：{reason} 「优先」会退回未隔离运行。':
    'No usable sandbox mechanism on this machine: {reason} "Prefer" will fall back to running unsandboxed.',
  '选择：{mode}': 'Selected: {mode}',
  '实际：已隔离（{mechanism}）': 'Actual: isolated ({mechanism})',
  '读取范围：{read}': 'Read scope: {read}',
  '网络：{network}': 'Network: {network}',
  '本机机制不支持网络隔离，这一项不会生效。':
    'The available mechanism does not isolate the network; this setting has no effect.',
  读取不受限: 'reads unrestricted',

  /* ── 跨项目共享（C02） ─────────────────────────────── */
  跨项目共享: 'Cross-project sharing',
  '共享是显式、单向、只读的：目标项目只能读这里列出的路径，不会获得本项目的写权限或凭据。没有默认共享；撤销会取消本进程里正在使用它的运行。':
    'Sharing is explicit, one-way and read-only: the target project can only read the paths listed here, and gains no write access or credentials from this project. There is no default sharing; revoking cancels runs in this process that are using it.',
  对外共享: 'Shared out',
  接受的共享: 'Shared in',
  共享给: 'Share with',
  共享路径: 'Paths',
  '浏览…': 'Browse…',
  '只读浏览本项目目录；链接与 .icolink 不会列出。':
    "Read-only browse of this project's directory; symlinks and .icolink are not listed.",
  上一级: 'Up',
  加入当前目录: 'Add current folder',
  加入选中的文件: 'Add selected files',
  '正在读取目录…': 'Reading folder…',
  项目根目录: 'Project root',
  这个目录是空的: 'This folder is empty',
  打开目录: 'Open folder',
  加入: 'Add',
  '目录条目超过 400 个，只列了前 400 个。': 'More than 400 entries; only the first 400 are listed.',
  我确认这些疑似凭据文件可以共享: 'I confirm these suspected credential files may be shared',
  '目录里有疑似凭据文件，先勾选确认再建立共享。':
    'The folder contains suspected credential files; tick the confirmation before creating the share.',
  '只读浏览：选中后只写入共享路径，建立授权仍要预检。':
    'Read-only browse: selections only fill the paths field; creating a share still requires preview.',
  这个路径已经在列表里了: 'That path is already in the list',
  '一次最多共享 8 个路径': 'At most 8 paths per share',
  '已加入 {n} 个路径': 'Added {n} path(s)',
  '每行一个，相对本项目目录': "One per line, relative to this project's directory",
  共享备注: 'Sharing note',
  建立共享: 'Create share',
  '还没有共享。': 'No shares yet.',
  '共享给 {name}': 'Shared with {name}',
  '来自 {name}': 'From {name}',
  只读: 'Read-only',
  撤销: 'Revoke',
  '没有其他可用项目可共享。': 'No other project is available to share with.',
  '先选一个目标项目。': 'Choose a target project first.',
  '至少写一个共享路径。': 'Enter at least one path to share.',
  已建立共享: 'Share created',
  已撤销共享: 'Share revoked',
  '撤销后取消的运行：{count} 个': 'Runs cancelled by the revoke: {count}',

  /* ── MCP 客户端权限（C02） ─────────────────────────── */
  'MCP 客户端': 'MCP clients',
  '客户端 id': 'Client id',
  显示名: 'Display name',
  '允许的 Harness': 'Allowed harnesses',
  允许的项目: 'Allowed projects',
  动作: 'Actions',
  允许的工作目录: 'Allowed working directories',
  '每行一个；留空 = 跟随全局，不额外收窄': 'One per line; empty follows the global roots without narrowing',
  '配额：活跃任务': 'Concurrent runs',
  '留空 = 默认 8；0 = 不限': 'Empty = default 8; 0 = unlimited',
  '同时进行的运行上限；留空 = 默认 8；0 = 不限': 'Concurrent run limit; empty = default 8; 0 = unlimited',
  '配额：每分钟派发': 'Dispatches per minute',
  '留空 = 默认 30；0 = 不限': 'Empty = default 30; 0 = unlimited',
  '每分钟最多派发几次；留空 = 默认 30；0 = 不限': 'Dispatches per minute; empty = default 30; 0 = unlimited',
  工作区根: 'Workspace roots',
  跟随全局: 'Follow global',
  配额: 'Quota',
  '活跃 {n} / 每分钟 {m}': 'active {n} / per minute {m}',
  默认: 'Default',
  读取: 'Read',
  派发: 'Dispatch',
  高风险确认: 'High-risk confirmation',
  '每个客户端是一套独立权限：能调哪些 Harness、哪些项目、哪些动作。内置 default 默认只读（能读列表与状态，不能派发、取消或改预算）；要跑任务请给接入方建一个具名客户端，从最小权限开始。':
    'Each client is its own permission set: which harnesses, projects and actions it may use. The built-in default is read-only (lists and status only; no dispatch, cancel or budget changes). Create a named client for anything that runs tasks, starting from the least privilege.',
  '它只要求调用参数带 confirm: true，用来防误触；不是独立的人类审批通道。':
    'It only requires the call argument confirm: true to prevent accidental calls; it is not an independent human approval channel.',
  '工作目录限制的是「Agent 从哪里启动」，不是操作系统层面的文件访问：沙箱关闭时，Agent 启动的 CLI 仍继承当前用户权限，原则上能读该用户可读的其它文件。处理不可信任务时请启用沙箱，或改用受限账户 / 虚拟机。':
    'The working directory restricts where the agent starts, not OS-level file access: with the sandbox off, the CLI inherits the current user’s permissions and can read anything that user can. For untrusted tasks, enable the sandbox or use a restricted account / VM.',
  '需要 confirm: true': 'Require confirm: true',
  保存客户端: 'Save client',
  清空表单: 'Clear form',
  '* 或 claude,codex': '* or claude,codex',
  '留空 = 仅无项目的运行': 'Empty = runs without a project only',
  '* 或 broadcast,lead': '* or broadcast,lead',
  无: 'None',
  编辑: 'Edit',
  '正在编辑 {id}；改 id 请新建一个。': 'Editing {id}; create a new client to change the id.',
  '先填客户端 id。': 'Enter a client id first.',
  客户端已保存: 'Client saved',
  已删除客户端: 'Client deleted',
  工作流读取: 'Workflow read',
  工作流运行: 'Workflow run',
  '允许的工作流 ID': 'Allowed workflow IDs',
  '留空 = 不允许任何工作流；逗号分隔 wf_ 开头的 id': 'Empty = no workflows allowed; comma-separated wf_ IDs',
  '工作流运行需要 confirm: true': 'Workflow runs require confirm: true',
  工作流权限: 'Workflow permissions',
  允许的工作流项目: 'Allowed workflow projects',
  '留空 = 沿用允许的项目；* = 全部（仍受允许项目约束）':
    'Empty = inherit allowed projects; * = all (still capped by allowed projects)',

  /* ── 触发器草稿与实时状态（C01-1 / C03-1） ───────────── */
  '未保存（原触发器已被删除，保存会新建一条）':
    'Unsaved (the original trigger was deleted; saving creates a new one)',
  '正在编辑的触发器已被删除，改动仍保留在表单里':
    'The trigger being edited was deleted; your changes are still in the form',
  '撤销已生效，但有 {count} 个运行没能取消，请在运行列表里手动停止。':
    'Revoked, but {count} runs could not be cancelled; stop them from the run list.',

  /* ── 触发器实时状态（C03-1） ───────────────────────── */
  '下次（预计）': 'Next (estimated)',
  '已过预计时间，等待调度': 'Past the estimate; waiting for the scheduler',
  触发原因: 'Triggered by',
  未记录: 'Not recorded',
  最近运行: 'Latest run',
  没有记录: 'No record',

  /* ── 运行视图（C03-2） ─────────────────────────────── */
  运行视图: 'Run view',
  对话: 'Conversation',
  时间线: 'Timeline',
  '{s} 秒': '{s}s',
  '第 {n} 次': 'Attempt {n}',
  '依赖 {list}': 'Depends on {list}',
  '{n} 个产物': '{n} artifacts',
  下载全文: 'Download full text',
  '按原始文件预览；识别状态见上面的条目。': 'Previewed from the original file; see the status above for OCR.',

  /* ── 运行预演（C04-1） ─────────────────────────────── */
  预演: 'Preview',
  运行预演: 'Run preview',
  去运行: 'Go to run',
  并发上限: 'Concurrency cap',
  协作轮数: 'Rounds',
  不限: 'Unlimited',
  已设置: 'Configured',
  沙箱: 'Sandbox',
  未启用: 'Disabled',
  '不可用（{mode}）': 'Unavailable ({mode})',
  条件执行: 'Conditional',
  可执行: 'Executable',
  不执行: 'Not executed',
  从这个出口开始连线: 'Start connecting from this output',
  '已选起点：切到目标节点按 Enter 连接，Escape 取消':
    'Start point selected: move to the target node and press Enter to connect, Escape to cancel',
  已撤销: 'Undone',
  已重做: 'Redone',
  汇合: 'Join',
  '多条分支汇到一起，决定下游什么时候开始': 'Collect several branches and decide when downstream starts',
  全部成功: 'All succeed',
  任一成功: 'Any succeeds',
  够数即可: 'Enough succeed',
  /* ── 预演使用服务端执行计划（U01） ─────────────────── */
  模式: 'Mode',
  '预演失败：这份流程现在不能启动': 'Preview failed: this workflow cannot start right now',
  原因未知: 'Unknown reason',
  '{n} 个任务 · {c} 个条件 · {j} 个汇合': '{n} tasks · {c} conditional · {j} joins',
  '按任务图执行（lead 模式）': 'Runs the task graph (lead mode)',
  候选执行者: 'Candidate harnesses',
  '{n} 个任务没有指定执行者，由编排层在候选里分配':
    '{n} tasks have no harness; the orchestrator assigns one from the candidates',
  实际隔离: 'Actual isolation',
  未隔离: 'No isolation',
  '要求隔离但本机做不到：{reason}': 'Isolation required but unavailable on this machine: {reason}',
  '已隔离（{mechanism}）': 'Isolated ({mechanism})',
  '汇合：{label}': 'Join: {label}',
  '条件：{ref} {op} {value}': 'Condition: {ref} {op} {value}',
  '条件分支的真实走向要等上游输出后才能确定；这里只标出可能路径。':
    'Branch outcomes are only known once upstream output exists; this preview shows possible paths only.',
  '子工作流已展开为普通任务。': 'Sub-workflows are expanded into ordinary tasks.',
  需要人工处理: 'Needs a human',
  '这一步没有独立的输出卡片：依赖、状态与产物见本行':
    'This step has no separate output card; dependencies, state and artifacts are on this row',
  加载更早的事件: 'Load earlier events',
  '正在加载…': 'Loading…',
  '时间线已加载 {n} 条；快照只带最近 24 条，更早的完整历史见审计记录。':
    'Timeline loaded with {n} events; the snapshot only carries the latest 24, and the full history is in the audit log.',
  '这次运行还没有可显示的事件。': 'This run has no events to show yet.',
  '（本次运行内存里最多保留最近 {n} 条事件）': ' (this run keeps at most the latest {n} events in memory)',
  测试: 'Test',
  测试触发器: 'Test trigger',
  现在不能启动: 'Cannot start right now',
  可以启动: 'Can start',
  '测试只校验，不会创建运行，也不占去重与限频窗口。':
    'The test only validates; it creates no run and does not consume dedupe or rate-limit windows.',
  预检: 'Pre-check',
  目录: 'Directory',
  '文件 · {size}': 'File · {size}',
  '目录 {path} 里有疑似凭据文件：{list}': 'Directory {path} looks like it contains credentials: {list}',
  '（只扫描了前 {n} 项，可能还有更多）': ' (only the first {n} entries were scanned; there may be more)',
  '{from} → {to}：{n} 个路径（预检只读，不会创建授权）':
    '{from} → {to}: {n} paths (pre-check only; no share is created)',
  '搜索节点…': 'Search nodes…',
  搜索节点: 'Search nodes',
  '搜索节点（Enter 定位第一个匹配）': 'Search nodes (Enter jumps to the first match)',
  '{n} 个匹配': '{n} matches',
  未选择模板: 'No template selected',
  重试与复核: 'Retry & review',
  输入与产物: 'Inputs & artifacts',
  '小地图：点击定位': 'Minimap: click to jump',
  '已选 {n} 个节点；拖动任一选中节点会一起移动，Delete 会一起删除。':
    '{n} nodes selected; dragging any of them moves the group, and Delete removes them together.',
  '这个模板有任务图：启动时固定按图执行（lead 模式），默认模式不生效。':
    'This template has a task graph: it always runs the graph (lead mode) on start, so the default mode does not take effect.',
  所有上游都完成后才开始下游: 'Downstream starts after every upstream finishes',
  '任意一条上游成功就开始下游，其余不等': 'Downstream starts on the first success; the rest are not awaited',
  成功数量达到设定值就开始下游: 'Downstream starts once the configured number succeed',
  汇合方式: 'Join mode',
  '决定下游什么时候开始；被条件跳过的分支不算成功。':
    'Decides when downstream starts; branches skipped by a condition do not count as success.',
  需要几条成功: 'Successes required',
  '不能超过上游数量，否则永远等不齐。':
    'Must not exceed the number of upstreams, or it can never be satisfied.',
  '汇合的上游：{list}': 'Join upstreams: {list}',
  '还没有上游：从至少两个任务各拉一条线到这个节点。':
    'No upstream yet: connect at least two tasks into this node.',
  子工作流: 'Sub-workflow',
  '把另一份模板当成一个节点，启动前展开成任务':
    'Treat another template as a node and expand it into tasks before launch',
  选择模板: 'Choose a template',
  '（不存在）': ' (missing)',
  引用的模板: 'Referenced template',
  '启动前会把它的任务展开到这里；参数按名字沿用，只支持一层。':
    'Its tasks are expanded here before launch; parameters are inherited by name, one level only.',

  /* ── 身份与示例：这些字符串在中英文下本来就一样 ─────── */
  // `t('Harness')` 是统计表第一列；它本身就是英文，译文照抄。
  Harness: 'Harness',

  /* ── UI-03：监听健康、向导、Webhook 接入 ─────────────── */
  正在监听: 'Watching',
  '能看到这个页面说明服务在运行；关掉应用后监听会一起停止。':
    'If you can see this page the service is running; closing the app stops watching too.',
  '已挂起，但现在跑不起来': 'Armed, but cannot run right now',
  '自动触发不会跑；点「立即触发」仍可人工跑一次，但不会重新启用。':
    'Automatic triggers are off; "Fire now" still runs once manually and does not re-enable them.',
  '定时与文件监听只在桌面服务运行时生效；关掉应用就会停止。':
    'Schedules and file watching only run while the desktop service is running; closing the app stops them.',
  '模板或执行者有问题，触发会被拒绝；先修好下面的原因。':
    'The template or a harness is broken, so triggers will be rejected; fix the reasons below first.',
  '每 {span}检查一次；只在应用运行时生效。': 'Checks every {span}; only while the app is running.',
  '正在监听 {n} 个路径{scope}。': 'Watching {n} path(s){scope}.',
  '（含子目录）': ' (including subdirectories)',
  '（仅根目录）': ' (root only)',
  '不自动触发，只在你点「立即触发」时执行。': 'Does not run automatically; only when you click "Fire now".',
  '绑定的模板已不存在，触发会被拒绝。': 'The bound template no longer exists; triggers will be rejected.',
  '事件被去重：同一事件在去抖窗口内只算一次。':
    'Event deduplicated: the same event only counts once within the debounce window.',
  '触发被限频：{detail}': 'Trigger was rate-limited: {detail}',
  '文件监听路径无效：{detail}': 'File watch path is invalid: {detail}',
  '监听范围不完整：{detail}': 'Watch scope is incomplete: {detail}',
  '触发器已停用，自动触发不会跑。': 'Trigger is disabled; automatic triggers will not run.',
  '上次被跳过：{detail}': 'Last attempt was skipped: {detail}',
  '{time} · 约 {span}后': '{time} · in about {span}',
  '这只是按上次运行加间隔的估计，不是保证执行时间。':
    'This is only an estimate from the last run plus the interval; it is not a guaranteed run time.',
  'Webhook 接入信息': 'Webhook integration',
  请求方式: 'Method',
  接口路径: 'Endpoint',
  鉴权: 'Authorization',
  'Bearer <服务令牌>': 'Bearer <service token>',
  '已设置（不回显）': 'Set (not shown)',
  事件去重: 'Event dedupe',
  口令: 'Secret',
  'eventId · 600 秒': 'eventId · 600 seconds',
  '未设置（知道地址就能触发）': 'Not set (anyone with the URL can trigger)',
  复制请求模板: 'Copy request template',
  请求模板已复制: 'Request template copied',
  '复制失败，请手动选中下面的模板': 'Copy failed; select the template below manually',
  '把请求模板里的服务令牌、Webhook 口令与本机地址换成真实值。口令不会显示在界面上，忘了就重设一个。':
    'Replace the service token, Webhook secret, and local address in the request template with real values. The secret is never shown in the UI; reset it if you forget it.',
  '第 {current} / {total} 步': 'Step {current} of {total}',
  上一步: 'Back',
  下一步: 'Next',
  '下一步：确认': 'Next: review',
  新建自动化: 'New automation',
  关闭向导: 'Close wizard',
  执行什么: 'What to run',
  执行策略: 'Run policy',
  确认: 'Review',
  '什么时候执行？': 'When should it run?',
  定时执行: 'On a schedule',
  '每隔一段时间自动跑一次。': 'Runs automatically at a fixed interval.',
  '指定文件或目录发生变化后跑。': 'Runs when the selected files or folders change.',
  '收到外部 HTTP 请求时跑一次。': 'Runs once when an external HTTP request arrives.',
  手动执行: 'Manual only',
  '只有你点「立即触发」时才跑。': 'Only runs when you click "Fire now".',
  '执行哪个工作流？': 'Which workflow should it run?',
  '按什么策略执行？': 'How should it run?',
  每隔多少秒: 'Interval (seconds)',
  留空表示不设口令: 'Leave empty for no secret',
  '高级设置（限频、预算）': 'Advanced (rate limit, budget)',
  确认后保存: 'Review and save',
  '保存后可以直接测试一次；测试只校验，不会创建运行。':
    'You can test it right after saving; tests only validate and never create a run.',
  保存并测试: 'Save and test',
  '不用向导，直接填表': 'Skip the wizard and fill the form',
  文件触发器至少要有一个监听路径: 'A file trigger needs at least one watch path',
  自动化: 'Automation',
  间隔: 'Interval',
  递归子目录: 'Recurse into subdirectories',
  限频: 'Rate limit',
  '最小间隔 {min} 秒 · 每小时最多 {max} 次': 'Minimum interval {min}s · at most {max} runs per hour',
  '最长运行 {n} 分钟': 'Max runtime {n} minutes',
  用全局设置: 'Use global setting',
  未设置: 'Not set',
  '{n} 个': '{n}',

  /* ── UI-05：节点说明 ─────────────────────────────────── */
  这个节点做什么: 'What this node does',
  上游任务: 'the upstream task',
  '当「{source}」的输出{op}「{value}」时，走「成立」一侧；否则走「不成立」一侧。':
    'When the output of "{source}" {op} "{value}", take the "matched" side; otherwise take the "not matched" side.',
  '还没有填匹配内容：填上之后，才能判断该走「成立」还是「不成立」。':
    'No match text yet: fill it in to decide which side to take.',
  '任意一个上游成功就继续；其余分支失败不影响下游。':
    'Continues as soon as any upstream succeeds; failures in other branches do not block downstream.',
  '至少 {n} 个上游成功才继续。': 'Continues only after at least {n} upstreams succeed.',
  '全部 {n} 个上游都成功才继续。': 'Continues only after all {n} upstreams succeed.',
  '上游：{list}': 'Upstreams: {list}',
  '被条件跳过的分支不算成功。': 'Branches skipped by a condition do not count as successes.',
  '修改会立即反映在画布上；保存前不会影响已有运行。':
    'Changes show on the canvas immediately; existing runs are unaffected until you save.',

  /* ── UI-05：权限范围选择器 ───────────────────────────── */
  选择范围: 'Choose scope',
  关闭选择器: 'Close picker',
  '搜索名称或 ID…': 'Search name or ID…',
  '允许全部（*）': 'Allow all (*)',
  清空选择: 'Clear selection',
  应用: 'Apply',
  '选择…': 'Choose…',
  '勾选后点「应用」；结果写回输入框。':
    'Tick the items and press Apply; the result is written back to the field.',
  '没有匹配的项。': 'No matches.',
  '留空 = 不限制（服务端默认）；勾「允许全部」等于写 *。':
    'Empty = unlimited (server default); "Allow all" writes *.',
  '留空 = 仅允许不带项目的运行；勾「允许全部」等于写 *。':
    'Empty = only runs without a project; "Allow all" writes *.',
  '不选 = 服务端默认；勾「允许全部」等于写 *。': 'Nothing selected = server default; "Allow all" writes *.',

  /* ── UI-06：首次使用向导 ─────────────────────────────── */
  '第一次用 icolink？': 'First time with icolink?',
  开始快速开始: 'Start quick start',
  不再显示: "Don't show again",
  快速开始: 'Quick start',
  关闭快速开始: 'Close quick start',
  安全边界: 'Boundaries',
  第一个任务: 'First task',
  '工作目录是 Agent 真正读写项目的位置，也是它被允许工作的范围；它不改变操作系统的文件权限。':
    'The working directory is where the agent actually reads and writes the project and the scope it is allowed to work in; it does not change OS file permissions.',
  '例如 D:/Projects/MyProject': 'e.g. D:/Projects/MyProject',
  用默认目录: 'Use default folder',
  '留空表示沿用当前工作目录；之后可以在输入框左侧的目录按钮里随时更换。':
    'Leave empty to keep the current working directory; you can change it anytime from the directory button next to the composer.',
  '将使用这个工作目录。': 'This working directory will be used.',
  '完成快速开始时会把这个目录设为工作目录。':
    'Finishing quick start will set this folder as the working directory.',
  确认执行者: 'Confirm harnesses',
  'icolink 不内置模型：它调用你本机已经装好的 Agent CLI。至少有一个可用就能开始。':
    'icolink ships no model: it calls Agent CLIs already installed on this machine. One usable harness is enough to start.',
  了解安全边界: 'Understand the boundaries',
  '工作目录限制的是「Agent 从哪里启动」，不是操作系统层面的文件访问。沙箱关闭时，CLI 仍继承当前用户的文件权限。':
    "The working directory limits where the agent starts, not file access at the OS level. With the sandbox off, CLIs still inherit the current user's file permissions.",
  '不隔离（默认）': 'No isolation (default)',
  '只限制工作目录；CLI 继承当前用户权限。':
    'Only the working directory is limited; the CLI inherits your user permissions.',
  优先隔离: 'Prefer isolation',
  '有系统级机制就启用；没有就说明原因后按未隔离运行。':
    'Use OS isolation when available; otherwise explain why and run unisolated.',
  强制隔离: 'Require isolation',
  '本机做不到就拒绝启动，不静默降级。':
    'Refuse to start if this machine cannot do it; never silently downgrade.',
  跑第一个任务: 'Run your first task',
  '选一条示例，完成后会填入输入框；点「发送」才会真正启动。也可以先不运行。':
    'Pick a sample; it will be placed in the prompt and only starts when you press Send. You can also skip running.',
  '跳过，直接开始': 'Skip and start',
  完成并填入任务: 'Finish and fill the task',
  '重新看一遍工作目录、执行者与安全边界': 'Review the working directory, harnesses and boundaries again',
  重新打开: 'Reopen',
  '{n} 个可用。': '{n} usable.',
  '之后可以在设置 → 关于里重新打开快速开始。': 'You can reopen quick start later under Settings → About.',
  凭据不一致: 'Credential conflict',
  '已填入默认目录；不存在会退回白名单里的第一项。':
    'Filled the default folder; if it does not exist the first allowed folder is used.',
  已检测到: 'Detected',
  '快速开始完成。': 'Quick start finished.',
  '快速开始完成。确认执行者后点「发送」才会真正启动。':
    'Quick start finished. Check the harness and press Send to actually start.',
  '本机可用机制：{mechanism}。它限制的是文件写入范围，读取与网络取决于机制。':
    'Available mechanism: {mechanism}. It limits file writes; reads and network depend on the mechanism.',
  '本机没有可用的系统级沙箱：选「强制」会拒绝启动，「优先」会退回未隔离运行。':
    'No OS-level sandbox available: "Require" refuses to start; "Prefer" falls back to unisolated runs.',
  缺凭据: 'Missing credentials',
  '还没有可用执行者：可以先去 Harness 详情页完成登录或补齐凭据（已配好的 CLI 可能稍等重检即可）；也可以跳过，之后再配。':
    'No usable harness yet: sign in or finish credentials on the harness details page (an already configured CLI may appear after re-detecting); or skip and configure later.',
  '还没有检测到任何执行者。': 'No harness detected yet.',
  '这个目录不存在或不可用，换一个再试。': 'That directory does not exist or cannot be used; try another.',
  先看看这个目录: 'Look around this folder',
  '让一个执行者读目录、总结项目；空目录就写一份 README。':
    'Have one agent read the folder and summarise the project; write a README if it is empty.',
  '在当前工作目录里列出文件，用 5 句话总结这个项目是做什么的；如果目录是空的，就创建 README.md 写一段简介。':
    'List the files in the current working directory and summarise what this project does in five sentences; if the folder is empty, create README.md with a short introduction.',
  试一次多执行者协作: 'Try multi-agent collaboration',
  '两个执行者各自描述项目结构，汇总者对比共同点与差异。':
    'Two agents describe the project structure; a synthesiser compares what they agree and differ on.',
  '让两个执行者分别用三句话描述当前目录的项目结构，最后由汇总者列出两者的共同点与差异。':
    'Have two agents each describe the project structure in three sentences, then let the synthesiser list their common points and differences.',
  先不运行: 'Do not run yet',
  '直接进入界面，之后自己写第一条指令。': 'Go straight to the UI and write your first prompt later.',

  /* ── UI-06：示例模板与帮助 ───────────────────────────── */
  从示例开始: 'Start from an example',
  '选一份小图，建成你的模板再改；不会覆盖现有模板。':
    'Pick a small graph, turn it into your own template and edit it; existing templates are untouched.',
  关闭示例: 'Close examples',
  '示例会建成新模板，不会改动现有模板。':
    'Examples become new templates; existing templates are not changed.',
  使用这个示例: 'Use this example',
  '已从示例创建「{name}」': 'Created "{name}" from an example',
  '还没有可用的执行者：先在 Harness 详情页登录或添加，再回来使用示例。':
    'No usable harness yet: sign in or add one from the harness details page, then come back.',
  帮助: 'Help',
  '帮助（F1 或 ?）': 'Help (F1 or ?)',
  '按 F1 或 ? 随时打开。': 'Press F1 or ? anytime.',
  关闭帮助: 'Close help',
  三个词: 'Three terms',
  '本机装好的 Agent CLI。icolink 不内置模型，只负责调度、权限与记录。':
    'An Agent CLI already installed on this machine. icolink ships no model; it handles orchestration, permissions and records.',
  '这一次 Agent 真正读写的位置，也是它被允许工作的范围；白名单不是操作系统隔离。':
    'Where this agent actually reads and writes — also the scope it is allowed to work in; not OS isolation.',
  '广播、圆桌、接力、主管：决定一条指令怎么分给多个执行者。':
    'Broadcast, roundtable, relay, lead: how one instruction is split across several agents.',
  常见操作: 'Common tasks',
  '跑第一条任务：选执行者 → 写指令 → 发送；附件可以拖进来。':
    'First task: pick harnesses → write the prompt → send; drag files in to attach them.',
  '建项目：把目录、默认执行者与历史绑在一起；项目之间默认互不可见。':
    'Projects bind a folder, default harnesses and history together; projects cannot see each other by default.',
  '工作流：在画布上编排多步任务；模板可以保存、预演、从示例开始。':
    'Workflows: arrange multi-step tasks on the canvas; templates can be saved, previewed, or started from an example.',
  '触发器：定时、文件变化或外部 HTTP 请求自动跑模板。':
    'Triggers: run a template on a schedule, on file changes, or from an external HTTP request.',
  'MCP：让其他 Agent 通过本机 MCP 调用 icolink；默认身份只读。':
    'MCP: let other agents call icolink over local MCP; the built-in identity is read-only.',
  边界: 'Boundaries',
  '工作目录限制的是启动位置，不是文件访问；沙箱关闭时 CLI 继承当前用户权限。不可信的 Agent 请用受限账户或虚拟机。':
    "The working directory limits the start location, not file access; with the sandbox off, CLIs inherit the current user's permissions. For untrusted agents, use a restricted account or a VM.",
  重新打开快速开始: 'Reopen quick start',
  键盘: 'Keyboard',
  'Enter 发送，Shift + Enter 换行；Cmd/Ctrl + Enter 也可以发送。':
    'Enter sends, Shift + Enter adds a line; Cmd/Ctrl + Enter also sends.',
  'Cmd/Ctrl + K 聚焦指令框，Cmd/Ctrl + B 折叠侧栏。':
    'Cmd/Ctrl + K focuses the prompt, Cmd/Ctrl + B collapses the sidebar.',
  'F1 或 ? 打开帮助；Esc 关闭对话框。': 'F1 or ? opens help; Esc closes dialogs.',
  '画布：Tab 到节点端口，Enter 开始连线，再选目标节点按 Enter。':
    'Canvas: Tab to a node port, Enter starts a connection, then pick a target and press Enter.',
  任务状态分布: 'Task status distribution',
  '按任务状态分布 · 共 {n} 个任务': 'By task state · {n} tasks in total',
  '其中 {n} 个任务需要人工处理，不会自动重试。':
    '{n} task(s) need human attention and will not retry automatically.',
  其他: 'Other',
  可重试: 'Retryable',
  需要修改配置: 'Fix configuration first',
  基本信息: 'Basics',
  触发条件: 'Trigger conditions',
  执行参数: 'Run parameters',
  执行限制: 'Execution limits',
  '最小间隔、每小时上限、最长运行': 'Min interval, hourly cap, max runtime',
  仅根目录: 'Root only',
  '去抖 {n} 秒': 'Debounce {n}s',
  文件监听: 'File watching',
  等待外部调用: 'Waiting for external calls',
  仅手动触发: 'Manual only',
  '外部系统 POST /fire 时会触发。': 'Triggers when an external system POSTs to /fire.',
  // H2：用户操作失败时的「哪件事 + 为什么」。标签本身也走 t()。
  加载产物: 'Load artifacts',
  下载产物: 'Download artifact',
  打开产物: 'Open artifact',
  打开统计: 'Open stats',
  加载统计: 'Load stats',
  加载审计记录: 'Load audit log',
  导出审计: 'Export audit log',
  加载共享目录: 'Load shared folder',
  保存项目: 'Save project',
  预览共享: 'Preview share',
  选择共享目录: 'Choose shared folder',
  打开续跑: 'Open resume',
  加载工作空间: 'Load workspace',
  刷新工作空间: 'Refresh workspace',
  冻结工作空间: 'Freeze workspace',
  打开黑板: 'Open board',
  打开恢复的运行: 'Open resumed run',
  '{label}失败：{reason}': '{label} failed: {reason}',
  '操作失败：{reason}': 'Action failed: {reason}',
  '工作目录：{path}': 'Working directory: {path}',
  设置工作目录: 'Set working directory',
  '选择目录…': 'Choose folder…',
  安装目录: 'Installation directory',
  '自动找不到时，选择这个 Harness 的安装目录':
    'When auto-detection fails, choose this harness’s installation directory',
  '已指定安装目录；清空后保存则恢复自动查找。':
    'Installation directory saved; clear it and save to return to automatic lookup.',
  '自动找不到时，选择这个 Harness 的安装目录（通常是应用所在的文件夹，或其上一级）。':
    'When auto-detection fails, choose this harness’s installation directory (usually the app folder or its parent).',
  '已填入目录，点「保存」后按它重新查找。': 'Directory filled in; click Save to look it up there.',
  '添加目录…': 'Add folder…',
  项目目录: 'Project directory',
  '找到 {n} 组设置': 'Found {n} settings section(s)',
  没有匹配的设置: 'No matching settings',
  执行选项: 'Run options',
  '1–12 的整数': 'Whole number, 1–12',
  更多附件方式: 'More attachment options',
  添加文件: 'Attach files',
  会话配置: 'Session setup',
  '写一条指令，开始这次协作': 'Write a prompt to start this collaboration',
  '在左侧勾选参与协作的 Harness': 'Pick the harnesses that join on the left',
  '在左侧确认或调整参与协作的 Harness（可用项已默认勾选）':
    'Check or adjust the harnesses on the left (available ones are selected by default)',
  '将并行发送给 {n} 个 Harness': 'Sending in parallel to {n} harnesses',
  '将发送给 {n} 个 Harness': 'Sending to {n} harnesses',
  '在下方描述任务；需要时附带材料、调整执行选项':
    'Describe the task below; attach materials or adjust run options if needed',
  '点「发送」或按回车；运行后可切到「任务」「时间线」查看每一步':
    'Click Send or press Enter; switch to Tasks or Timeline to watch each step',
  当前协作模式: 'Current mode',
  更多: 'More',
  '按当前配置立刻创建一次运行（会记入「最近」）':
    'Start a run with the current config now (recorded in Recent)',
  只停止正在进行的那一次触发运行: 'Stop only the trigger run that is in progress',
  '测试（不启动）': 'Test (no run)',
  '只校验模板、执行者、目录与口令，不创建运行':
    'Validates template, harnesses, folders and token only; creates no run',
  '启用状态随「保存」生效。': 'Enabled state takes effect on Save.',
  收起配置面板: 'Collapse settings panel',
  展开配置面板: 'Expand settings panel',
  '上次 · {state}': 'Last · {state}',
  配置面板: 'Settings panel',
  节点: 'Node',
  先在画布上选择一个节点: 'Select a node on the canvas first',
  手动填写模型名: 'Enter a model name manually',
  新建自动化步骤: 'New automation steps',
  快速开始步骤: 'Setup steps',
  运行结果: 'Run results',

  /* ── A-10：服务端静态原因、材料/失败说明与触发器跳过原因 ── */
  '所有节点都在条件不成立的一侧，本次没有执行任何任务':
    'Every node was on the false side of its condition; no task ran',
  上次退出时没有收尾: 'The previous session exited without finishing this run',
  '依赖运行已完成，开始执行': 'Dependency runs finished; starting now',
  '预算用尽，已按降级策略跳过最终汇总':
    'Budget exhausted; final synthesis was skipped under the degrade policy',
  没有可汇总的有效产出: 'No usable output to synthesize',
  汇总已取消: 'Synthesis cancelled',
  '进程中断，准备恢复': 'Process interrupted; preparing recovery',
  '严格引用模式下，结论仍未引用输入材料':
    'Even under strict citation mode, the conclusion does not cite the input materials',
  '本次结论没有引用输入材料（设置里可改为严格模式）':
    'The conclusion does not cite the input materials (strict mode is available in settings)',
  编排失败: 'Orchestration failed',
  解析队列已满: 'The extraction queue is full',
  '解析跑完了，但没有可信正文（常见于扫描件、只嵌入字体的 PDF）':
    'Parsing finished but produced no trustworthy text (common for scans or font-embedded PDFs)',
  '这类文件不做文本抽取，只能把原文件路径交给 Harness':
    'This file type is not text-extracted; only the original path is given to the harness',
  '超过单份解析预算，没有尝试抽取': 'Exceeds the per-file extraction budget; extraction was not attempted',
  '这一批的解析预算已经用完，没有轮到它': 'The batch extraction budget ran out before this file',
  解析线程崩溃: 'Extraction worker crashed',
  '解析池忙，本次没有排上': 'Extraction pool is busy; this file was not processed',
  解析被取消: 'Extraction was cancelled',
  '正文抽出来了，但纯文本副本没写成': 'Text was extracted but the plain-text copy was not written',
  '本机没有 OCR 引擎；图片按原文件交给支持图片输入的 Harness':
    'No OCR engine on this machine; the image is passed as a file to a vision-capable harness',
  'OCR 跑完了，但没有识别出文字（模糊、纯图形或语言包不匹配）':
    'OCR finished but recognized no text (blurry, graphic-only, or missing language data)',
  'OCR 引擎出错': 'OCR engine failed',
  '本次上传的 OCR 张数已用完；这张按原文件交给支持图片输入的 Harness':
    'The OCR quota for this upload is used up; this image is passed as a file to a vision-capable harness',
  这份材料没有可用的原文件: 'This material has no usable source file',
  '工作目录不可用，拒绝读取材料文件': 'The working directory is unavailable; material files cannot be read',
  材料文件不存在或不可读: 'The material file is missing or unreadable',
  '材料文件不在工作目录内，拒绝读取': 'The material file is outside the working directory; reading refused',
  材料不是普通文件: 'The material is not a regular file',
  这份材料没有可查看的正文: 'This material has no viewable text',
  正文读取失败: 'Failed to read text',
  '工作目录不可用，无法确认材料归属':
    'The working directory is unavailable; material ownership cannot be verified',
  '材料不在本次运行的工作目录内，未纳入':
    "The material is outside this run's working directory and was excluded",
  '文件不存在或不可读（可能已被移动或删除）':
    'The file is missing or unreadable (it may have been moved or deleted)',
  '执行超时，可以重试': 'Timed out; you can retry',
  '找不到可执行命令：检查这个 Harness 的安装与命令配置':
    'Command not found: check this harness installation and command settings',
  '权限不足：检查工作目录的读写权限': 'Permission denied: check read/write access to the working directory',
  '鉴权失败：检查这个 Harness 的密钥或登录状态':
    'Authentication failed: check this harness key or sign-in state',
  '参数不被接受：检查这个 Harness 的启动参数': 'Arguments rejected: check this harness launch arguments',
  '额度或余额不足：充值或换一把有额度的密钥，重试不会有用':
    'Quota or balance exhausted: top up or use a key with quota; retrying will not help',
  '输入超过模型的上下文上限：缩短指令或上游材料，或换更大上下文的模型':
    'Input exceeds the model context limit: shorten the prompt or upstream materials, or use a larger-context model',
  '模型名不被接受：检查这个 Harness 配置的模型是否存在':
    'Model name rejected: check that the model configured for this harness exists',
  这类失败还没有专门的说明: 'No specific explanation for this kind of failure yet',
  '触发了限流，可以稍后重试': 'Rate limited; try again later',
  '网络抖动，可以重试': 'Network glitch; you can retry',
  '执行进程异常退出，可以重试': 'Process exited unexpectedly; you can retry',
  '没有产出内容，可以重试': 'No output produced; you can retry',
  可以重试: 'You can retry',
  '未知错误（不自动重试）': 'Unknown error (no automatic retry)',
  上一次触发还在启动中: 'The previous trigger is still starting',
  触发器已停用: 'This trigger is disabled',
  同一事件已在去抖窗口内触发过: 'This event already fired within the debounce window',
  '距离上次触发不足 {min} 秒，还要等 {wait} 秒':
    'Less than {min} seconds since the last trigger; wait {wait} more seconds',
  '一小时内已触发 {recent} 次，达到上限 {max}':
    'Triggered {recent} times in the last hour, reaching the limit of {max}',
  '绑定的模板 {templateId} 已经不存在': 'The bound workflow {templateId} no longer exists',
  '{keys} 在设置/环境变量与凭据库中的值不一致；这个版本优先用库里的值':
    '{keys} differs between settings/environment and the credential store; this version prefers the value in the store.',

  /* ── A-10 收尾：运行说明 / 触发器原因的稳定 code 模板 ── */
  '没有可降级的内容，按停止处理': 'Nothing could be degraded; stopping the run',
  用户未授权追加预算: 'The user did not authorize extra budget',
  预算用尽: 'Budget exhausted',
  '{label} 放宽到 {value}': '{label} raised to {value}',
  '，改动：{changes}': ', changes: {changes}',
  '，未改参数': ', parameters unchanged',
  '；分支工作区 {dir}（复制 {copied} 个文件{skipped}）':
    '; branch workspace {dir} ({copied} files copied{skipped})',
  '，跳过 {n} 个': ', {n} skipped',
  '；原运行带了 {count} 份输入材料，本次没有自动继承；需要时请按原路径读取，或重新上传后再发起。':
    '; the original run carried {count} input files, which were not inherited; read them from the original paths or upload them again if needed.',
  '（{files} 个文件）': ' ({files} files)',
  '；{n} 个任务在条件不成立的一侧，本次不执行':
    '; {n} tasks sit on the false side of a condition and will not run',
  '进程被中断，已恢复': 'The interrupted run was recovered',
  没有输出: 'no output',
  '（试了 {n} 个 Harness）': ' (tried {n} harnesses)',
  总时长: 'Total duration',
  '参与 Agent': 'Agents',
  输出总量: 'Output',
  并发任务: 'Concurrent tasks',
  不再开启新的协作轮: 'Do not start new collaboration rounds',
  '跳过最终汇总，直接用已有产出收尾': 'Skip final synthesis and wrap up with the output so far',
  '并发降到 1': 'Limit concurrency to 1',
  不再引入新的执行者: 'Do not introduce new agents',
  '预算用尽（{why}），已按停止策略结束': 'Budget exhausted ({why}); stopped under the stop policy',
  '预算用尽（{why}），等待授权继续': 'Budget exhausted ({why}); waiting for authorization to continue',
  '预算用尽（{label}）：{changes}': 'Budget exhausted ({label}): {changes}',
  '已授权追加预算：{applied}': 'Extra budget authorized: {applied}',
  '等待 {count} 个依赖运行结束：{ids}': 'Waiting for {count} dependent runs to finish: {ids}',
  '第 {index} 个汇总者没给出内容（{error}），正在换人重试':
    'Summarizer #{index} produced nothing ({error}); trying the next one',
  '汇总失败：{error}{tried}': 'Synthesis failed: {error}{tried}',
  '{count} 个任务复核到修改上限仍未通过，需要人工处理：{titles}':
    '{count} tasks still failed review after the revision limit; manual attention needed: {titles}',
  '质量检查：{reason}': 'Quality check: {reason}',
  '{name} 没有产出，接力在这里停下': '{name} produced no output; the relay stopped here',
  '第 {round} 轮全员给出 [共识]，讨论提前结束':
    'All participants reached [CONSENSUS] in round {round}; the discussion ended early',
  '任务「{taskId}」失败，连带 {blocked} 个后续任务未执行':
    'Task "{taskId}" failed; {blocked} downstream tasks were not run',
  '任务「{taskId}」改满 {revisions} 次仍未通过复核，已标记为待人工确认':
    'Task "{taskId}" still failed review after {revisions} revisions; marked as needing manual confirmation',
  '主管的任务图没有通过校验（{problem}），正在请它修正一次':
    'The lead task graph failed validation ({problem}); asking the lead to fix it once',
  '主管两次都没给出合法的任务图（{why}），已按你的设置退化为广播':
    'The lead failed twice to produce a valid task graph ({why}); falling back to broadcast as configured',
  '主管两次都没给出合法的任务图：{why}。已停止，未执行任何子任务。如果确实希望把原任务直接发给所有人，可在这次请求里设置 planFallback=broadcast。':
    'The lead failed twice to produce a valid task graph: {why}. The run was stopped without executing any subtask; set planFallback=broadcast in the request to send the original task to everyone instead.',
  '续跑计划无法转成任务图：{detail}': 'The resume plan could not be converted into a task graph: {detail}',
  '编排失败：{detail}': 'Orchestration failed: {detail}',
  要求沙箱但无法提供: 'Sandbox isolation was requested but is not available on this machine',
  要求资源上限但无法提供: 'Resource limits were requested but are not available on this machine',
  '这些已完成任务的产出文件已经不在了，本次重新执行：{ids}':
    'These completed tasks no longer have their output files; re-running them now: {ids}',
  '有 {count} 个复用文件缺失（{paths}），已从材料清单里移除':
    '{count} reused files are missing ({paths}); removed from the material list',
  '复用 {done} 个已完成任务{files}，继续执行 {todo} 个未完成任务{skipped}':
    'Reused {done} completed tasks{files}; continuing with {todo} unfinished tasks{skipped}',
  '恢复：{reason}': 'Recovered: {reason}',
  '分支自 {parentId}{changes}{workspace}{carry}': 'Branched from {parentId}{changes}{workspace}{carry}',
  '这次运行还没拆解出任务，直接重新发起即可':
    'This run was interrupted before any task was planned; start it again',
  '已经自动恢复过 {attempt} 次，再崩一次就不再自动重试':
    'Already auto-recovered {attempt} times; one more crash and it will not retry automatically',
  '任务「{tasks}」在中断时正在执行，无法确定是否已写入文件':
    'Task(s) "{tasks}" were running when interrupted; it is unknown whether their files were written',
  '任务「{tasks}」的结束原因无法自动判断':
    'The end state of task(s) "{tasks}" could not be determined automatically',
  '任务「{tasks}」在中断前已经失败，重跑前请先确认原因':
    'Task(s) "{tasks}" had already failed before the interruption; check the cause before re-running',
  '被中断的任务已标记可重跑，继续执行剩余 {total} 个节点':
    'Interrupted tasks are marked safe to re-run; continuing with the remaining {total} nodes',
  '继续执行剩余 {pending} 个节点（已复用的成果不重跑）':
    'Continuing with the remaining {pending} nodes (reused output is not re-run)',
  '所有节点都已完成，没有需要恢复的部分': 'All nodes are already complete; nothing to recover',
  '定时触发（每 {sec} 秒）': 'Scheduled trigger (every {sec} seconds)',
  '文件变化：{path}': 'File changed: {path}',
  '无法监听 {target}：路径不存在或不可访问':
    'Cannot watch {target}: the path does not exist or is not accessible',
  '无法监听 {target}：没有可用的工作区范围': 'Cannot watch {target}: no workspace scope is available',
  '无法监听 {target}：不在授权的工作区范围内':
    'Cannot watch {target}: outside the authorized workspace scope',
  '监听 {target} 出错：{error}': 'Error watching {target}: {error}',
  '无法监听 {target}：{error}': 'Cannot watch {target}: {error}',
  手动触发: 'Manual trigger',
  桌面端手动触发: 'Manual trigger from the desktop app',
  '目录过多或层级过深，只监听了前 {dirs} 个目录（上限 {maxDirs} 个 / 深度 {maxDepth}）':
    'Too many directories or too deep; only the first {dirs} directories are watched (limit {maxDirs} dirs / depth {maxDepth})',
  '预算用尽，已按降级策略用已有产出收尾（接力未跑完）':
    'Budget exhausted; wrapped up with the output so far under the degrade policy (relay did not finish)',
  '预算用尽，已按停止策略用已有产出收尾（接力未跑完）':
    'Budget exhausted; wrapped up with the output so far under the stop policy (relay did not finish)',
  用户放弃了恢复: 'The user dismissed recovery',
  上次退出时这次运行没有收尾: 'The previous session exited without finishing this run',
  进程异常退出后自动恢复: 'Auto-recovered after the process exited unexpectedly',

  /* ── 第三轮审计修复 B-01 ~ B-07：质量/续跑/材料/事件/自检模板 ── */
  定义状态: 'Definition',
  配置: 'Configuration',
  '有问题，需要先修复': 'Problem found; fix it first',
  有效: 'Valid',
  调度状态: 'Scheduling',
  上次触发: 'Last triggered',
  执行历史: 'Execution history',
  上次运行: 'Last run',
  适配全图: 'Fit all',
  '适配全图（保持可读下限）': 'Fit all (keeps a readable minimum zoom)',
  适配选中: 'Fit selection',
  适配选中节点: 'Fit selected node(s)',
  先在画布上选择节点: 'Select a node on the canvas first',
  '先在画布上选择一个节点，再点「适配选中」。':
    'Select a node on the canvas first, then click "Fit selection".',
  '选中的节点在可读比例下仍超出视野：已保持 {zoom}% 下限，可拖动平移查看。':
    'The selected node(s) still exceed the viewport at a readable zoom; kept the {zoom}% minimum, pan to view them.',
  '全图在可读比例下放不下：已保持 {zoom}% 可读下限，部分节点在视野外；可手动缩小，或选中节点后点「适配选中」。':
    'The whole graph does not fit readably; kept the {zoom}% minimum and some nodes are outside the viewport. Zoom out manually, or select nodes and use "Fit selection".',
  设置分类: 'Settings categories',
  常规: 'General',
  运行与执行: 'Run and execution',
  数据与历史: 'Data and history',
  工作目录与权限: 'Workspace and permissions',
  '模型与 Harness': 'Models and harnesses',
  '网络与 MCP': 'Network and MCP',
  关于与更新: 'About and updates',
  常规设置: 'General settings',
  外观与语言: 'Appearance and language',
  会话默认: 'Session defaults',
  历史与保留: 'History and retention',
  高风险选项: 'High-risk options',
  '以下选项会改变文件访问范围或进程隔离边界，修改前请确认后果；保存后对新启动的运行生效。':
    'These options change file access scope or process isolation boundaries. Confirm the consequences before saving; changes apply to newly started runs.',
  隔离边界与风险说明: 'Isolation boundaries and risks',
  '每个 Harness 的模型、启动命令与密钥在左侧 Harness 列表的详情里配置；设置页不再重复第二套入口。':
    'Each harness configures its own model, launch command, and credentials in the harness list on the left; settings does not duplicate that form.',
  '去 Harness 列表': 'Go to harness list',
  '历史记录中的原始原因：{reason}': 'Original reason from the historical record: {reason}',
  桌面端确认恢复: 'Recovered after desktop confirmation',
  '{missing} 个历史成果文件已不存在{action}': '{missing} historical output files no longer exist{action}',
  '，{n} 个任务将重新执行': ', {n} tasks will be re-run',
  '，已从材料清单移除': ', removed from the material list',
  '这次运行没有任务图，无法按任务续跑': 'This run has no task graph and cannot be resumed by task',
  '这次运行只记录了前 {tasks} 个任务，另外 {truncated} 个没有存下来，无法安全续跑':
    'Only the first {tasks} tasks of this run were recorded; {truncated} more were not saved, so it cannot be resumed safely',
  '剩下的任务都在条件不成立的一侧，本次没有需要执行的部分':
    'All remaining tasks sit on the false side of their conditions; nothing needs to run',
  '所有任务都已完成，没有需要继续的部分': 'All tasks are already complete; there is nothing to continue',
  '任务「{taskId}」没有条件求值记录（上游「{whenRef}」不会重跑），请连同条件上游一起重跑':
    'Task "{taskId}" has no condition evaluation record (upstream "{whenRef}" will not re-run); re-run the conditional upstream together with it',
  '任务「{taskId}」依赖的「{dep}」既没有完成，也不在可以重跑的列表里':
    'Task "{taskId}" depends on "{dep}", which is neither complete nor in the re-run list',
  '任务依赖成环：{path}': 'Task dependencies form a cycle: {path}',
  '有 {count} 个任务失败：{ids}': '{count} tasks failed: {ids}',
  '有 {count} 个任务因上游失败未执行': '{count} tasks were not run because upstream failed',
  '任务 {taskId} 要求独立复核，但复核未完成':
    'Task {taskId} requires independent review, but the review was not completed',
  '任务 {taskId} 声明要产出 {files}，但没有记录到这些文件':
    'Task {taskId} declared output files {files}, but none were recorded',
  '任务 {taskId} 已完成但输出为空': 'Task {taskId} completed with empty output',
  '任务 {taskId} 的产出没有被追踪到（目录不可读或过大），来源未知':
    'Output of task {taskId} was not tracked (directory unreadable or too large); origin unknown',
  '任务 {prev} 与任务 {taskId} 的输出开头完全相同，疑似重复内容':
    'Task {prev} and task {taskId} have identical output openings; likely duplicated content',
  '{owners} 都声明要产出 {file}，可能互相覆盖':
    '{owners} all declare output {file}; they may overwrite each other',
  '未知的解析状态「{status}」': 'Unknown extraction status "{status}"',
  '内容实际是 {mediaType}，不是文本；已按原文件处理':
    'The content is actually {mediaType}, not text; kept as an original file',
  '图片不做 OCR，会按原始文件交给支持图片输入的 Harness':
    'Images are not OCRed; the original file is passed to a harness that supports image input',
  排队派发: 'Queued',
  开始执行: 'Started',
  开始汇总: 'Synthesis started',
  汇总换人重试: 'Synthesis retry',
  用户取消: 'Cancelled by user',
  预算降级: 'Budget degraded',
  上次退出时未收尾: 'Orphaned by previous exit',
  状态回退被拒绝: 'State regression rejected',
  总时长超时: 'Hard timeout',
  空闲超时: 'Idle timeout',
  终止超时: 'Termination timeout',
  输出超过原始字节上限: 'Raw output byte limit exceeded',
  输出超过字数上限: 'Output character limit exceeded',
  进程被信号终止: 'Process killed by signal',
  'Harness 未就绪': 'Harness not ready',
  进程非零退出: 'Non-zero exit code',
  指令过长: 'Prompt too long',
  调用参数不合法: 'Invalid invocation',
  资源上限不可用: 'Resource limits unavailable',
  工作目录授权失效: 'Working directory authorization expired',
  无法启动进程: 'Failed to spawn process',
  找不到命令: 'Command not found',
  进程错误: 'Process error',
  已恢复: 'Recovered',
  等待人工确认: 'Waiting for manual confirmation',
  无需恢复: 'Nothing to recover',
  已忽略恢复: 'Recovery dismissed',
  恢复失败: 'Recovery failed',
  '自动触发不会跑；「立即触发」仍可人工跑一次（不会重新启用自动触发）':
    'Automatic triggering will not run; "Trigger now" still works manually (without re-enabling automatic triggering)',
  权限与模板: 'Permissions and workflow',
  '{tasks} 个任务 · 执行者 {harnesses} · 模式 {mode}': '{tasks} tasks · harnesses {harnesses} · mode {mode}',
  要求隔离但本机做不到: 'Isolation was requested but is not available on this machine',
  当前设置无法启动这个工作流: 'This workflow cannot be started with the current trigger settings',
  文件触发器没有配置路径: 'This file trigger has no configured paths',
  '监听路径 {target}': 'Watch path {target}',
  'webhook 口令': 'Webhook secret',
  '已配置：/fire 必须带匹配的 x-icolink-trigger-secret':
    'Configured: /fire must include the matching x-icolink-trigger-secret header',
  '未配置：知道地址就能触发': 'Not configured: anyone who knows the URL can trigger it',
  最近一次事件: 'Latest event',
  '{eventId} · {at}（同一 eventId 在 600 秒内只跑一次）':
    '{eventId} · {at} (the same eventId runs only once within 600 seconds)',
  本进程内还没有收到过事件: 'No events received in this process yet',
  '每 {everySec} 秒；只在桌面端常驻时生效':
    'Every {everySec} seconds; only active while the desktop app is running',
  递归: 'recursive',
  '；Linux 回退实现最多 512 个目录 / 深度 8，超出会记录':
    '; Linux fallback watches at most 512 directories / depth 8; truncation is recorded',
  '{path}（{scope}{linuxNote}）': '{path} ({scope}{linuxNote})',
  监听路径不可用: 'The watch path is unavailable',

  /* ── 使用指南（蒙版分步教程） ───────────────────────── */
  '左上角品牌行的 ? 图标随时打开这份指南；F1 或 ? 也可以，Esc 关闭。':
    'The ? icon in the brand row at the top-left reopens this guide anytime; F1 or ? also works, and Esc closes it.',
  准备第一次运行: 'Get ready for your first run',
  '在这里一次配好工作目录、执行者与安全边界，并选一个示例任务；点「完成并填入任务」后只填入输入框，点「发送」才会真正启动。':
    'Set the working directory, harnesses, and safety boundary here, and pick a sample task. Finish and fill only writes the prompt into the composer; nothing starts until you press Send.',
  '使用指南（左上角问号或 F1）会逐步框出页面位置；最后一步「准备第一次运行」可以配好工作目录、确认执行者、选择安全边界并挑一个示例任务。':
    'The guide (the ? at the top-left, or F1) frames each part of the page in turn; its final step, Get ready for your first run, sets the working directory, confirms harnesses, picks a safety boundary, and offers a sample task.',
  '使用指南（F1 或 ?）': 'Guide (F1 or ?)',
  使用指南: 'Guide',
  关闭指南: 'Close guide',
  总览: 'Overview',
  '欢迎使用 icolink': 'Welcome to icolink',
  'icolink 把本机装好的多个 Agent CLI 组织成一次协作：你写一条指令，它负责拆解、调度、权限和记录。':
    'icolink brings the Agent CLIs installed on this machine into one collaboration: you write a prompt and it handles decomposition, scheduling, permissions, and records.',
  '左侧是导航：会话、工作流、触发器、项目与 Harness 列表。':
    'The left side is navigation: sessions, workflows, triggers, projects, and your harness list.',
  '中间是当前页面：会话页写指令、看运行；工作流页编排多步任务；触发器页配置自动运行。':
    'The middle is the current page: sessions for prompts and runs, workflows for multi-step task graphs, triggers for scheduled or external runs.',
  '右上角圆圈里的 ? 随时打开这份指南；F1 或 ? 也可以，Esc 关闭。':
    'The ? in the top-right circle reopens this guide anytime; F1 or ? also works, and Esc closes it.',
  基础: 'Basics',
  '广播并行分发；接力按列表顺序传递，后一位看到前一位的产出并继续推进；圆桌多轮互评；主管先拆解任务、再汇总复核。':
    'Broadcast fans out in parallel; relay passes in list order so each sees the previous output; roundtable runs multiple review rounds; lead splits the work and then synthesizes and reviews.',
  '切换协作模式、轮数、结束后汇总、汇总者或预算，都只对下一次发送生效。':
    'Changing the mode, rounds, final synthesis, synthesizer, or budget applies to the next send only.',
  发起协作: 'Start a collaboration',
  '在左侧确认或调整参与协作的 Harness（可用项已默认勾选）；执行者没装好或凭据缺失时，列表会标出状态。':
    'Confirm or adjust the participating harnesses on the left (available ones are checked by default); the list marks missing installs or credentials.',
  '在下方描述任务；需要时附带材料、调整执行选项。输入区左侧的目录按钮可以切换本次工作目录。':
    'Describe the task below; attach materials and adjust run options as needed. The folder button beside the prompt switches the working directory for this task.',
  '点「发送」或按回车；运行后可切到「任务」「时间线」查看每一步，对话页签保留每轮往返。':
    'Click Send or press Enter; once running, switch to Tasks or Timeline to follow each step, while the Chat tab keeps each exchange.',
  '运行后顶部会出现质量、材料、产出、运行工作空间与黑板；「更多」菜单里是续跑、存为模板、分支与导出。':
    'While a run is open, the top bar shows Quality, Materials, Artifacts, Run workspace, and Board; More holds Resume, Save as template, Branch, and Export.',
  'Enter 发送，Shift + Enter 换行；Cmd/Ctrl + Enter 也可以发送；Cmd/Ctrl + K 聚焦指令框，Cmd/Ctrl + B 折叠侧栏。':
    'Enter sends and Shift + Enter adds a newline; Cmd/Ctrl + Enter also sends; Cmd/Ctrl + K focuses the prompt, Cmd/Ctrl + B collapses the sidebar.',
  '项目、统计与审计': 'Projects, stats, and audit',
  '统计与审计在侧栏顶部入口；审计可按时间范围、类型与关键词筛选，并导出 jsonl。':
    'Stats and Audit are at the top of the sidebar; audit filters by date range, type, and keyword, and exports jsonl.',
  画布与模板: 'Canvas and templates',
  '画布工具栏：添加节点、搜索节点、切换网格、自动布局、缩放、适配全图与适配选中；节点可以拖动，从端口拖出连线。':
    'Canvas toolbar: add nodes, search, change the grid, auto-layout, zoom, fit all, and fit selection; drag nodes and pull edges from their ports.',
  自动运行模板: 'Run templates automatically',
  '执行限制：0 表示用全局设置。只能比全局更严。启用状态随「保存」生效。':
    'Limits: 0 uses the global setting, and limits can only be stricter than global. Enabled state takes effect when you save.',
  '定时与文件监听只在桌面服务运行时生效；关掉应用就会停止。这只是按上次运行加间隔的估计，不是保证执行时间。':
    'Schedules and file watches run only while the desktop service is up, and stop when the app closes. The next time is only an estimate based on the last run plus the interval, not a guaranteed start time.',
  '新建自动化在抽屉内以紧凑表单完成：选模板、触发方式（定时/文件变化/外部事件/仅手动）、名称、参数、执行限制与启用；测试结果在抽屉内联显示，不再弹出向导或模态框。':
    'New automation is a compact form inside the drawer: pick a template, trigger type (schedule/file change/external event/manual), name, params, limits and enabled; test results render inline in the drawer with no wizard or modal.',
  '常规、运行与数据': 'General, execution, and data',
  '设置弹窗左侧有分类目录：常规、运行与执行、数据与历史、工作目录与权限、模型与 Harness、网络与 MCP、关于与更新；滚动时高亮当前类，点击可跳转。顶部搜索可直达设置项，默认隐藏高级设置。':
    'Settings has a category index on the left: General, Run & execute, Data & history, Folders & permissions, Models & harnesses, Network & MCP, and About & updates; scrolling highlights the current group and clicking jumps to it. Search finds settings directly, and advanced options are hidden by default.',
  工作目录与隔离: 'Folders and isolation',
  '这些选项集中在「工作目录与权限」分类，带「高风险选项」徽标；保存后只对新启动的运行生效。':
    'These options live under Folders & permissions with a High-risk badge, and saving applies them only to newly started runs.',
  扩展: 'Extras',
  'Harness、MCP 与网络': 'Harnesses, MCP, and network',
  '同时进行的运行上限；留空 = 默认 8；0 = 不限。每分钟最多派发几次；留空 = 默认 30；0 = 不限。高风险确认只要求调用参数带 confirm: true，用来防误触；不是独立的人类审批通道。':
    'Concurrent run limit: blank = default 8, 0 = unlimited. Dispatches per minute: blank = default 30, 0 = unlimited. High-risk confirmation only requires confirm: true in the call to prevent accidents; it is not an independent human approval channel.',
  '「关于与更新」里可以检查更新：只从本仓库的 GitHub Release 下载，校验清单签名、文件哈希与包内版本，覆盖前整目录备份、失败自动回滚。':
    "About & updates checks for updates: downloads only from this repository's GitHub Release, verifies the manifest signature, file hash, and packaged version, backs up the whole directory before replacing, and rolls back on failure.",
  收尾: 'Wrap-up',
  快捷键与边界: 'Shortcuts and boundaries',
  'F1 或 ? 打开指南；Esc 关闭对话框。': 'F1 or ? opens the guide; Esc closes dialogs.',
  '数据保存在 ~/.icolink 与 ~/icolink-backups；交互式卸载会询问是否删除，静默卸载保留。':
    'Data lives in ~/.icolink and ~/icolink-backups; interactive uninstall asks whether to delete it, silent uninstall keeps it.',
  '安装包会创建桌面 icolink.lnk 与开始菜单 icolink\\icolink.lnk（覆盖式，图标取自随包 icolink.ico，不单放卸载快捷方式）；便携版不写注册表、不建快捷方式。':
    'The installer creates desktop icolink.lnk and Start Menu icolink\\icolink.lnk (overwriting in place, icon from the bundled icolink.ico, with no separate uninstall shortcut); the portable build writes no registry entries or shortcuts.',
  任务明细: 'Task details',
  项目与共享: 'Projects & sharing',
  '跨项目共享、文件范围与项目导出仍在这里管理；侧栏会话直接按工作目录分组。':
    'Cross-project sharing, file scope, and project export are managed here; sidebar sessions are grouped directly by working directory.',
  '{date}：{runs} 次运行，{done} 次完成，{steps} 个步骤':
    '{date}: {runs} runs, {done} completed, {steps} steps',
  会话已删除: 'Session deleted',
  '有 {n} 条记录没能从磁盘删除，已保留在列表里。':
    '{n} record(s) could not be removed from disk and were kept in the list.',
  '会话已删除，但部分附属数据未能清理。': 'Session deleted, but some attached data could not be cleaned up.',
  会话已取消归档: 'Session unarchived',
  会话已归档: 'Session archived',
  会话操作: 'Session actions',
  '切换工作目录后已清空旧的附件（{n} 个）。':
    'Switched working directory; cleared {n} attachment(s) from the old one.',
  删除会话: 'Delete session',
  '删除这个会话？共 {n} 轮对话，删除后无法恢复。':
    'Delete this session? {n} turn(s) will be removed permanently.',
  '只想让它从列表里消失可以改用「归档会话」，记录仍会保留。':
    'Use Archive session instead if you only want it out of the way; the record stays.',
  '在 {name} 中新建会话': 'New session in {name}',
  多: 'More',
  少: 'Less',
  '工作目录在传输期间已切换，这次上传没有加入当前会话。':
    'The working directory changed during the upload, so the file was not added to this session.',
  工作空间: 'Workspace',
  工作空间操作: 'Workspace actions',
  在此工作空间新建会话: 'New session in this workspace',
  归档会话: 'Archive session',
  无归属会话: 'Unassigned sessions',
  活跃热力图: 'Activity heatmap',
  '活跃热力图：{n} 天里有 {active} 天运行过，单日最多 {max} 次。':
    'Activity heatmap: runs on {active} of {n} days, up to {max} per day.',
  '管理工作目录…': 'Manage working directories…',
  还没有项目: 'No projects yet',
  // B-03 证据与溯源 / B-04 溯源报告导出
  '导出 JSON': 'Export JSON',
  '导出 Markdown': 'Export Markdown',
  证据: 'Evidence',
  证据与溯源: 'Evidence & provenance',
  证据分类: 'Evidence categories',
  无效: 'Invalid',
  已过期: 'Stale',
  缺少引用记录: 'No citation record',
  产物: 'Artifacts',
  外部来源: 'External sources',
  结论引用: 'Conclusion citations',
  任务与复核: 'Tasks & review',
  'provenance 归属': 'Provenance owner',
  'provenance 所属运行': 'Provenance run',
  '{n} 个产物路径未能登记到索引。': '{n} artifact path(s) could not be indexed.',
  '{n} 已复核': '{n} reviewed',
  '{n} 已过期': '{n} stale',
  '{n} 无效': '{n} invalid',
  '{n} 有效': '{n} valid',
  '{n} 未复核': '{n} unreviewed',
  '{n} 未通过': '{n} failed review',
  '{n} 未验证': '{n} unverified',
  '{n} 独立性未确认': '{n} with unconfirmed independence',
  '产物 {n}': '{n} artifact(s)',
  '产物 {n} 个{truncated}': '{n} artifact(s){truncated}',
  产物列表里没有这个路径: 'This path is not in the artifact list',
  '产物或追踪列表在记录中被截断，以上只包含已保存部分。':
    'The artifact or tracking list was truncated in the record; only the saved part is shown.',
  '任务 {n}': '{n} task(s)',
  任务记录里没有这个编号: 'This id is not in the task records',
  '任务：{id}': 'Task: {id}',
  修订记录: 'Revisions',
  共享产物: 'Shared artifacts',
  '复核概览：{items}': 'Review overview: {items}',
  复核策略: 'Review policy',
  复核者: 'Reviewer',
  '复核：{reviewed}/{total} 已复核': 'Review: {reviewed}/{total} reviewed',
  '复核：{reviewed}/{total} 已复核 · {pending} 待处理':
    'Review: {reviewed}/{total} reviewed · {pending} pending',
  '复核：{status}': 'Review: {status}',
  '复核：{status} · 复核者 {reviewer} · 策略 {policy} · 独立性 {independence}':
    'Review: {status} · reviewer {reviewer} · policy {policy} · independence {independence}',
  '外部来源 {n}': '{n} external source(s)',
  尝试次数: 'Attempts',
  已追踪: 'Tracked',
  '开始 / 结束': 'Start / end',
  引用: 'Citations',
  '引用 {n}': '{n} citation(s)',
  '引用 {raw}：{status}{reason}': 'Citation {raw}: {status}{reason}',
  '引用 {valid} 有效 / {invalid} 需核查 · 任务 {tasks} · 材料 {materials} · 产物 {artifacts} · 外部来源 {external}':
    'Citations: {valid} valid / {invalid} to check · tasks {tasks} · materials {materials} · artifacts {artifacts} · external sources {external}',
  '执行者：{name}': 'Executor: {name}',
  摘录: 'Excerpt',
  摘要: 'Summary',
  无法确认: 'Unverified',
  '未复核（UNREVIEWED）': 'Unreviewed (UNREVIEWED)',
  未确认: 'Unconfirmed',
  '未记录 sha256': 'sha256 not recorded',
  未记录任务: 'Task not recorded',
  未追踪: 'Not tracked',
  '材料 {n}': '{n} material(s)',
  材料清单里没有这个编号: 'This id is not in the material list',
  来源信息: 'Source info',
  来源路径: 'Source path',
  查看正文: 'View text',
  查看证据与溯源: 'View evidence & provenance',
  '正在读取材料正文…': 'Loading material text…',
  正文截断: 'Text truncated',
  '没有 provenance 记录。': 'No provenance record.',
  没有登记这个外部来源: 'This external source is not registered',
  '溯源报告已导出。': 'Provenance report exported.',
  '状态：{state}': 'State: {state}',
  独立性: 'Independence',
  生成时间: 'Generated at',
  '类型 / 编号': 'Type / id',
  质量结论: 'Quality verdict',
  '这次运行没有任务图或任务记录。': 'This run has no task graph or task records.',
  '这次运行没有可展示的产物记录（{n} 个路径登记失败）。':
    'This run has no displayable artifact records ({n} paths failed to index).',
  '这次运行没有登记外部来源。': 'This run has no registered external sources.',
  '这次运行没有记录到产物。': 'This run has no recorded artifacts.',
  '这次运行没有记录到引用结论。': 'This run has no recorded citations.',
  '这次运行没有质量检查记录。': 'This run has no quality check record.',
  '这次运行没有输入材料。': 'This run has no input materials.',
  追踪状态: 'Tracking state',
  预览附件: 'Preview attachment',
  '溯源报告（Markdown + JSON）': 'Provenance report (Markdown + JSON)',
  '历史运行：{id} ·': 'Historical run: {id} ·',
  '链接不合法或包含凭据，已隐藏': 'Link is invalid or contains credentials and was hidden',
  '（列表已截断）': ' (list truncated)',
  '（正文已截断）': ' (text truncated)',

  /* ── 批次 C：模板元数据、版本历史与按工作流统计 ── */
  模板元数据: 'Template metadata',
  领域: 'Domain',
  风险等级: 'Risk level',
  '风险：{level}': 'Risk: {level}',
  高: 'High',
  中: 'Medium',
  低: 'Low',
  必需能力: 'Required capabilities',
  '逗号分隔；例如 tools、jsonOutput': 'Comma-separated; for example tools, jsonOutput',
  预期交付物: 'Expected deliverables',
  一行一个: 'One per line',
  验收标准: 'Acceptance criteria',
  '一行一条，可检查、可判断': 'One per line; checkable and verifiable',
  '推荐 Harness': 'Recommended harnesses',
  '逗号分隔；只是建议，不要求本机已安装':
    'Comma-separated; advisory only, does not need to be installed locally',
  要求独立复核: 'Require independent review',
  复核独立性: 'Review independence',
  独立复核: 'Independent review',
  '不同 Harness': 'Different harness',
  不同服务提供方: 'Different provider',
  不同模型家族: 'Different model family',
  复核返工上限: 'Max review revisions',
  模板复核策略: 'Template review policy',
  版本历史: 'Version history',
  '保存模板后可以查看版本历史。': 'Save this template to see its version history.',
  加载版本历史: 'Load version history',
  '正在加载版本历史…': 'Loading version history…',
  '还没有版本历史。': 'No version history yet.',
  当前版本: 'Current version',
  对比相邻版本: 'Compare with previous version',
  与当前版本对比: 'Compare with current version',
  '正在对比版本…': 'Comparing versions…',
  '内容一致：两个版本没有差异': 'No differences between the two versions',
  '节点新增：{list}': 'Nodes added: {list}',
  '节点删除：{list}': 'Nodes removed: {list}',
  '节点修改：{list}': 'Nodes changed: {list}',
  '依赖新增：{list}': 'Dependencies added: {list}',
  '依赖删除：{list}': 'Dependencies removed: {list}',
  复核策略有变化: 'Review policy changed',
  '参数新增：{list}': 'Params added: {list}',
  '参数删除：{list}': 'Params removed: {list}',
  '参数修改：{list}': 'Params changed: {list}',
  整体目标有变化: 'Overall goal changed',
  预算有变化: 'Budget changed',
  执行者有变化: 'Executors changed',
  '元数据有变化：{list}': 'Metadata changed: {list}',
  未归属历史: 'Unattributed',
  '未归属（历史）': 'Unattributed (historical)',
  未知工作流: 'Unknown workflow',
  '接受 {a} · 修改 {m} · 拒绝 {r}': 'Accepted {a} · Modified {m} · Rejected {r}',
  暂无记录: 'No records',
  样本不足: 'Insufficient sample',
  样本: 'Sample',
  充足: 'Sufficient',
  用户确认: 'User confirmation',
  按工作流与版本比较: 'Compare by workflow and version',
  运行成功率: 'Run success rate',
  平均完成时间: 'Avg completion time',
  任务完成率: 'Task completion rate',
  平均修订次数: 'Avg revisions',
  未复核: 'Unreviewed',
  Token: 'Tokens',

  /* ── 批次 C 第二波：C-02 工作流测试模式与试运行 ── */
  试运行: 'Trial run',
  测试结果: 'Test results',
  待执行: 'Pending',
  交付物对比: 'Deliverables comparison',
  '满足 {done}/{total}': '{done}/{total} satisfied',
  没有声明预期交付物: 'No expected deliverables declared',
  '缺失：{list}': 'Missing: {list}',
  '满足：{list}': 'Satisfied: {list}',
  '实际产物：{list}': 'Actual artifacts: {list}',
  '依赖：{list}': 'Dependencies: {list}',
  '汇合：{mode}': 'Join: {mode}',
  '产物：{list}': 'Artifacts: {list}',
  '读取文件：{list}': 'Input files: {list}',
  '错误：{error}': 'Error: {error}',
  任务节点: 'Task nodes',
  没有任务节点: 'No task nodes',
  测试输入: 'Test inputs',
  '自动填充参数：{list}': 'Auto-filled params: {list}',
  '加载中…': 'Loading…',
  模拟测试通过: 'Simulation passed',
  模拟测试失败: 'Simulation failed',
  '模拟测试不启动真实 Harness，也不写入正式运行记录或统计。':
    'Simulation does not launch real harnesses or write to official run records or stats.',
  '原因：{reason}': 'Reason: {reason}',
  '仅模拟执行：验证任务图结构与交付物，不代表真实模型能力。':
    'Simulation only: validates the task graph and deliverables, not real model capability.',
  '节点完成 {done} · 失败 {failed} · 跳过 {skipped}':
    'Nodes completed {done} · failed {failed} · skipped {skipped}',
  '真实 Harness 试运行': 'Real harness trial run',
  '试运行结果标记为 trial，不计入正式运行列表与统计。':
    'Trial runs are marked as trial and excluded from the official run list and stats.',
  '还没有试运行结果。': 'No trial result yet.',
  '试运行不代表正式发布；仍需以正式运行为准。':
    'A trial run is not a release; official runs remain authoritative.',
  '试运行 ID：{id} · 状态：{state}': 'Trial run ID: {id} · State: {state}',
  '试运行未计入正式统计：{n} 次': 'Trial runs excluded from official stats: {n}',
  测试失败: 'Test failed',
  '正在运行模拟测试…': 'Running simulation…',
  '试运行已启动，等待结果…': 'Trial run started; waiting for results…',

  /* ── 已知用户可感知缺口修复：C-03 用户确认 / 复核独立性 / 质量明细 / C-04 统计 / MCP 说明 / C-02 选项 / C-01 列表摘要 ── */
  已接受: 'Accepted',
  需修改: 'Needs changes',
  已拒绝: 'Rejected',
  尚未确认: 'Not decided yet',
  '尚未记录用户确认（接受 / 需修改 / 拒绝）':
    'No user decision recorded yet (accept / needs changes / reject)',
  '用户确认：{decision}': 'User decision: {decision}',
  '备注：{note}': 'Note: {note}',
  '时间：{at}': 'Time: {at}',
  '试运行不支持用户确认，也不计入正式统计。':
    'Trial runs do not accept user decisions and are excluded from official stats.',
  '只有已完成的正式运行才能记录用户确认。': 'Only finished official runs can record a user decision.',
  '确认结论只能是接受、需修改或拒绝。': 'Decision must be accepted, needs changes, or rejected.',
  '备注最多 200 字。': 'The note can be at most 200 characters.',
  '已记录用户确认：{decision}': 'User decision recorded: {decision}',
  确认结论: 'Confirm result',
  确认运行结论: 'Confirm run result',
  '记录你对本次结论的确认；统计页会按接受 / 修改 / 拒绝汇总。':
    'Record your decision on this result; stats summarize accepted / needs changes / rejected.',
  '备注或修改说明（可选）': 'Note or change requests (optional)',
  '最多 200 字；会随确认记录保存': 'Up to 200 characters; saved with the decision',
  接受结论: 'Accept result',
  拒绝: 'Reject',
  高级测试选项: 'Advanced test options',
  '测试参数（JSON）': 'Test params (JSON)',
  '任务模拟结果（JSON）': 'Task simulation outcomes (JSON)',
  '预期产物（JSON，任务 ID 到路径数组）': 'Expected artifacts (JSON, task ID to path array)',
  '指定失败任务 ID': 'Fail task ID',
  '指定超时任务 ID': 'Timeout task ID',
  '指定错误任务 ID': 'Error task ID',
  '留空表示默认全部成功；JSON 字段必须是对象。':
    'Leave blank to simulate all-success; JSON fields must be objects.',
  按当前选项重新测试: 'Run test with current options',
  '工作流工具：icolink_workflows_list（列出模板）、icolink_workflow_preview（预演，不启动 Harness）、icolink_workflow_run（运行，返回 runId）。':
    'Workflow tools: icolink_workflows_list (list templates), icolink_workflow_preview (preview, no harness launch), icolink_workflow_run (run, returns runId).',
  '工作流权限：读取/预演需要 workflow:read，运行需要 workflow:run；必须填写允许的工作流 ID（留空 = 不允许任何工作流）；允许的工作流项目与允许的项目取交集，只能收窄；勾选「工作流运行需要 confirm: true」后运行必须带 confirm: true；旧客户端缺少工作流配置默认拒绝，default 客户端只读。':
    'Workflow permissions: listing/preview needs workflow:read and running needs workflow:run; allowed workflow IDs are required (blank = no workflows allowed); allowed workflow projects intersect with allowed projects and can only narrow; when "Workflow runs require confirm: true" is checked, runs must send confirm: true; legacy clients without workflow config are denied by default and the default client is read-only.',
  '领域：{domain}': 'Domain: {domain}',
  '能力：{list}': 'Capabilities: {list}',
  '交付物 {n} 项': 'Deliverables: {n}',
  刷新版本历史: 'Refresh version history',
  '已保存模板自动加载版本历史；对比可查看改动与各版本运行统计。':
    'Saved templates load version history automatically; compare to see changes and per-version run stats.',
  '{label}：运行 {n} 次': '{label}: {n} runs',
  成功率未知: 'Success rate unknown',
  '成功率 {p}%': 'Success rate {p}%',
  '不含试运行 {n} 次': 'excludes {n} trial runs',
  '样本不足（{n}/3）': 'Insufficient sample ({n}/3)',
  '旧版本 v{v}': 'Previous version v{v}',
  '新版本 v{v}': 'New version v{v}',
  '运行样本不足时，成功率仅供参考。': 'When the run sample is small, success rates are for reference only.',
  按版本运行统计: 'Runs by version',
  在证据面板查看任务与质量: 'View tasks and quality in the evidence panel',
  '规则检查明细（{n}）': 'Rule check details ({n})',
  '任务复核明细（已复核 {reviewed} / 共 {total}）':
    'Task review details ({reviewed} reviewed / {total} total)',
  '这次运行没有任务复核记录。': 'This run has no task review records.',
  '摘要：{text}': 'Summary: {text}',
  '无法确认：{item}': 'Unverified: {item}',
  '跟随模板（{value}）': 'Follow template ({value})',
  '未显式设置时跟随模板的复核策略；节点显式选择优先。':
    'Follows the template review policy unless set explicitly; explicit node choice wins.',
  '节点未显式设置复核独立性时使用这里的默认值。':
    'Used as the default when a node does not set review independence explicitly.',
  '独立性：{value}': 'Independence: {value}',
  '{label} 不是合法 JSON': '{label} is not valid JSON',
  '{label} 必须是 JSON 对象': '{label} must be a JSON object',
  '{label} 格式不正确': '{label} has an invalid format',
  测试参数: 'Test params',
  任务模拟结果: 'Task simulation outcomes',
  预期产物: 'Expected artifacts',
  复核摘要: 'Review summary',

  /* ── P0-1 / P0-1a / P0-2：原始输出查看与失败状态 ─────── */
  输出被安全过滤丢弃: 'Output discarded by the safety filter',
  已过滤: 'Filtered',
  输出被过滤丢弃: 'Output filtered out',
  查看原始输出: 'View raw output',
  '有输出，但被展示过滤丢弃了。': 'There was output, but the display filter discarded it.',
  回答内容被安全过滤丢弃: 'Answer content was discarded by the safety filter',
  回答被安全过滤丢弃: 'Answer was discarded by the safety filter',
  '已过滤 {n} 行展示内容': '{n} display line(s) filtered',
  '已过滤 {n} 行': '{n} line(s) filtered',
  '原始输出过长，只保留末尾部分': 'Raw output was too long; only the tail was kept',
  '诊断被截断 {n} 行': '{n} diagnostic line(s) truncated',
  '步骤：{name}': 'Step: {name}',
  '标准输出（脱敏后、展示过滤前）': 'Standard output (redacted, before display filter)',
  '标准错误 stderr（脱敏后）': 'Standard error (stderr, redacted)',
  下载原始输出: 'Download raw output',
  '下载 stderr': 'Download stderr',
  '这一步没有保存过滤前的原始输出：旧版本记录不会保存它。如果这条运行早于展示过滤功能，卡片里当前显示的内容本身就是未过滤原文，可以继续用「下载全文」保存。':
    'Raw pre-filter output was not saved for this step (older records do not keep it). If this run predates the display filter, the content currently shown on the card is already the unfiltered original; use "Download full text" to save it.',
  '原始输出当前不可读取。': 'Raw output is currently unavailable.',
  '这一步没有保存可显示的原始文本。': 'No displayable raw text was saved for this step.',
  '（原文过长，只保留了末尾部分）': ' (raw text was too long; only the tail was kept)',
  '（stderr 过长，只保留了末尾部分）': ' (stderr was too long; only the tail was kept)',
  '这一步没有保存过滤前的原始输出（旧版本记录不保存它；若运行早于展示过滤，当前显示的内容本身就是原文）':
    'Raw pre-filter output was not saved for this step (older records do not save it; if the run predates the display filter, the content shown now is the original text).',
  '原始输出是脱敏后、展示过滤前的本地文本，可能包含工具输出、提示词回显或敏感片段；已脱敏已知密钥，但仍请勿随意分享。当前保持 fail-closed 安全取舍，查看原始输出不会放宽过滤规则。':
    'Raw output is the local redacted text captured before the display filter. It may contain tool output, prompt echoes, or sensitive fragments; known secrets were redacted, but do not share it casually. The fail-closed safety tradeoff stays in effect; viewing raw output never relaxes the filter rules.',
  '这个 Harness 还没就绪：检查登录、凭据与模型配置，可先在 Harness 详情里运行能力自检。':
    'This harness is not ready: check sign-in, credentials, and model settings; you can run the capability self-check in the harness details first.',
  '原始输出已保存在本地，可在步骤卡片点「查看原始输出」核对；当前保持 fail-closed 安全取舍，未放宽过滤，可调整提示词或换执行者后重试。':
    'Raw output is saved locally; click "View raw output" on the step card to inspect it. The fail-closed tradeoff remains in force; adjust the prompt or switch harness before retrying.',
  '脱敏后的原始输出可在步骤卡片的「查看原始输出」中核对（没有保存时会给出提示）；当前保持 fail-closed 安全取舍，未放宽过滤，可调整提示词或换执行者后重试。':
    'The redacted raw output can be inspected via "View raw output" on the step card (a notice appears if it was not saved). The fail-closed safety tradeoff remains in force; adjust the prompt or switch harness before retrying.',
  '这个 Harness 还没就绪': 'This harness is not ready',
  '模型或 CLI 没有写出正文：检查下面的 stderr 与模型配置，或重试一次。':
    'The model or CLI wrote no body text: check the stderr below and the model settings, or retry once.',
  '没有产出内容，可以重试；仍为空时检查模型配置与 stderr':
    'No output was produced; you can retry. If it is still empty, check the model settings and stderr.',
  '这个 Harness 还没就绪：检查登录、凭据与模型配置（缺一项都拿不到真正产出）':
    'This harness is not ready: check sign-in, credentials, and model settings (missing any one prevents real output).',
  '输出被展示过滤丢弃：没有可显示的正文；可在步骤卡片查看本地原始输出，调整提示词或换执行者后再试':
    'Output was discarded by the display filter, leaving no displayable body; view the local raw output on the step card, then adjust the prompt or switch harness before retrying.',

  /* ── P1-3a / P1-1 / P1-1a：费用三态、知识库与历史搜索/对比 ──────── */
  搜索历史: 'Search history',
  '搜索标题、结论、知识或产物…': 'Search titles, conclusions, knowledge, or artifacts…',
  知识库: 'Knowledge',
  对比运行: 'Compare runs',
  对比两次运行: 'Compare two runs',
  对比对象: 'Compare with',
  开始对比: 'Compare',
  范围: 'Scope',
  事实: 'Fact',
  结论: 'Conclusion',
  待验证: 'Needs verification',
  建议: 'Suggestion',
  '搜索知识内容…': 'Search knowledge…',
  '「最近记录条数」只控制每个工作空间初始显示多少条；「历史保留条数」决定磁盘上保留多少条运行记录。侧栏可通过搜索与「加载更多」浏览全部保留记录。':
    '"Recent runs" only controls how many are shown initially per workspace; "Run history retention" controls how many run records are kept on disk. Use search and "Load more" in the sidebar to browse all retained runs.',
  'A 的失败': 'Failures in A',
  'A：{a} · B：{b}': 'A: {a} · B: {b}',
  'B 的失败': 'Failures in B',
  '{done} 完成 · {failed} 失败 · {total} 步骤': '{done} completed · {failed} failed · {total} steps',
  一致: 'Same',
  不同: 'Different',
  '两次运行的结论文本一致。': 'The conclusions are identical.',
  估算: 'Estimated',
  '先打开一次运行再对比。': 'Open a run before comparing.',
  '先打开或运行一次会话，或先创建项目，再查看知识。':
    'Open or start a session, or create a project first, to view knowledge.',
  '共 {total} 条（扫描 {scanned} 次运行）': '{total} entries ({scanned} runs scanned)',
  '只显示所选范围（项目 / 工作空间 / 运行）内的知识，不跨项目合并。':
    'Shows only knowledge in the selected scope (project / workspace / run); never merges across projects.',
  实测: 'Measured',
  '实测 {m} 次 · 估算 {e} 次 · 未知 {u} 次': '{m} measured · {e} estimated · {u} unknown',
  '对比基于两份运行记录；没有记录的字段显示未知。':
    'Comparison uses the two stored run records; fields without records are shown as unknown.',
  '工作空间：{name}': 'Workspace: {name}',
  差异: 'Difference',
  '差异过长，只显示前 {n} 行。': 'The diff is long; showing only the first {n} lines.',
  '已展开加载的会话；磁盘保留上限 {retention} 条':
    'Loaded sessions expanded; disk retention limit {retention} runs',
  '当前运行：{name}': 'Current run: {name}',
  '当前运行：{title}': 'Current run: {title}',
  打开来源运行: 'Open source run',
  '找到 {n} 条匹配（已扫描 {scanned} 条磁盘保留记录）':
    '{n} matching runs ({scanned} retained records scanned)',
  指标: 'Metric',
  '新增 {added} 行，删除 {removed} 行。': '{added} line(s) added, {removed} removed.',
  '正在对比…': 'Comparing…',
  '正在搜索…': 'Searching…',
  '正在读取知识条目…': 'Loading knowledge entries…',
  步骤: 'Steps',
  '每个工作空间显示最近 {limit} 条；磁盘保留上限 {retention} 条':
    'Showing the latest {limit} per workspace; disk retention limit {retention} runs',
  没有匹配的会话: 'No matching sessions',
  '没有匹配的知识条目。': 'No matching knowledge entries.',
  '知识默认保留最近 {runs} 次运行；黑板保留最近 {board} 次。':
    'Knowledge is kept for the most recent {runs} runs; the shared board keeps the most recent {board}.',
  结论差异: 'Conclusion diff',
  耗时: 'Duration',
  '运行 A': 'Run A',
  '运行 B': 'Run B',
  '还没有其他运行可以对比。': 'No other run is available to compare yet.',
  '这个范围内还没有知识条目。': 'No knowledge entries in this scope yet.',
  '（估算）': ' (estimated)',
  '（含估算）': ' (includes estimates)',
  '（实测）': ' (measured)',
  '；扫描已到上限': '; scan limit reached',
  草稿: 'Draft',
  已确认阶段: 'Confirmed',
  已验证: 'Verified',
  有争议: 'Disputed',

  /* ── P1-5：解析降级与版本兼容状态 ─────────────────────────── */
  '未识别 {n} 条 JSON 事件，已降级保留原始行':
    '{n} unrecognized JSON event(s); degraded and kept the raw lines',
  '{n} 行非 JSON 输出，已保留原始行': '{n} non-JSON line(s); raw lines kept',
  已验证版本: 'Verified version',
  版本已变化: 'Version changed',
  本地探测版本: 'Locally detected version',
  '已验证版本 {version}：本机运行时自检已通过': 'Verified version {version}: local runtime self-check passed',
  '版本已变化，建议自检：能力画像基于 {profile}，当前为 {current}':
    'Version changed; self-check recommended: capability profile is for {profile}, current is {current}',
  '本地探测版本 {version}（尚未做运行时自检）':
    'Locally detected version {version} (runtime self-check not run yet)',
  '未知版本：未探测到版本号，也未做能力自检':
    'Unknown version: no version detected and no capability self-check',
  版本兼容: 'Version compatibility',

  /* ── P1-2：多会话并行与跨进程取消 ─────────────────────────── */
  '停止中…': 'Stopping…',
  '停止当前查看的运行 {id}': 'Stop the run being viewed: {id}',
  '已向持有这次运行的 icolink 进程发送停止请求，等待它确认…':
    'Sent a stop request to the icolink process that owns this run; waiting for confirmation…',
  已停止这次运行: 'This run was stopped',
  '这次运行已结束：{status}': 'This run ended: {status}',
  '持有进程尚未确认停止请求，请检查它是否仍在响应':
    'The owning process has not confirmed the stop request yet; check whether it is still responding',

  /* ── P1-7：无任务图运行重跑失败步骤 ───────────────────────── */
  重跑失败步骤: 'Rerun failed steps',
  开始重跑: 'Start rerun',
  未完成: 'Incomplete',
  依赖前序未完成: 'Waiting on unfinished earlier step',
  '复用已完成：{names}': 'Reusing completed: {names}',
  '将重跑 {n} 个失败或未完成的参与者，复用 {m} 个已完成参与者':
    'Will rerun {n} failed or unfinished participant(s) and reuse {m} completed participant(s)',
  '重跑产生新完成产出后会按原设置重新汇总；取消可随时停止。':
    'If the rerun produces newly completed output, synthesis runs again with the original settings; you can cancel at any time.',
  '重跑只追加新尝试并合并到原运行记录；取消可随时停止。':
    'The rerun appends new attempts and merges them into the original run record; you can cancel at any time.',
  这次运行没有需要重跑的步骤: 'This run has no steps to rerun',
  已开始重跑未完成步骤: 'Started rerunning unfinished steps',
  '这个运行已经开始重跑未完成步骤（或正被另一个 icolink 进程重跑），稍等一下再试':
    'This run is already rerunning unfinished steps (or another icolink process is rerunning it); try again shortly.',
  '无法为这次原地重跑建立安全的本地占位（数据目录或占位文件异常），请检查后再试':
    'Could not create a safe local claim for this in-place rerun (the data directory or claim file is unsafe); check it and try again.',
  以完全访问重跑: 'Rerun with full access',
  '这次重跑将沿用完全访问权限。': 'This rerun will keep full access.',
  'Harness 可以读写工作目录之外的任何文件，等于把这台机器的文件权限交给模型；只对这一次重跑生效。':
    'The harness can read and write any file outside the working directory, effectively handing the model this machine’s file permissions; applies to this rerun only.',
  仍然重跑: 'Rerun anyway',

  /* ── 批次 3：P1-6 决定闸门/返工/HTML 报告与体检/安全基线 ─── */
  环境体检: 'Environment check',
  '只读检查数据目录、配置、Harness 凭据来源、版本兼容、模型说明、安全边界与最近失败；不会自动调用模型或消耗额度。':
    'Read-only check of the data directory, config, harness credential source, version compatibility, model notes, safety boundaries, and recent failures; it never calls a model or consumes quota.',
  重新体检: 'Check again',
  '正在体检…': 'Checking…',
  '失败 {fail} 项 · 提醒 {warn} 项 · 共 {total} 项（只读，不调用模型）':
    '{fail} failed · {warn} warning(s) · {total} total (read-only, no model calls)',
  打开Harness详情: 'Open harness details',
  '打开 Harness 详情': 'Open harness details',
  重选安装目录: 'Choose installation directory',
  运行能力自检: 'Run capability self-check',
  '运行能力自检（会真实调用模型）': 'Run capability self-check (makes a real model call)',
  打开运行详情: 'Open run details',
  启用推荐安全基线: 'Enable recommended safety baseline',
  恢复启用前设置: 'Restore previous settings',
  打开设置: 'Open settings',
  '已打开登录终端。完成授权后回来点「重新体检」。':
    'Opened the login terminal. Come back and click Check again after authorizing.',
  '正在更新安全基线…': 'Updating safety baseline…',
  '当前没有可恢复的基线设置。': 'There are no baseline settings to restore.',
  已启用推荐安全基线: 'Recommended safety baseline enabled',
  已恢复启用前设置: 'Previous settings restored',
  检查项: 'Check item',
  发起返工: 'Start rework',
  '只有标记为「需修改」的正式运行才能发起返工。':
    'Only formal runs marked as needs changes can start rework.',
  '已发起返工运行：{id}': 'Started rework run: {id}',
  '下载 HTML 报告': 'Download HTML report',
  '当前环境不支持下载文件。': 'This environment cannot download files.',
  'HTML 报告已下载': 'HTML report downloaded',
  黑板快照: 'Board snapshot',
  '等待用户决定（接受 / 需修改 / 拒绝）': 'Waiting for user decision (accept / needs changes / reject)',
  '返工运行：{id}': 'Rework run: {id}',
  '只有已完成的正式运行（或等待用户决定的运行）才能记录用户确认。':
    'Only a finished formal run (or a run waiting at the decision gate) can record a user decision.',
  '工作流完成后等待确认（决定闸门）': 'Wait for confirmation after workflow completion (decision gate)',
  '正式工作流运行在最终收尾前等待接受/需修改/拒绝':
    'Formal workflow runs wait for accept / needs changes / reject before finalization',
  '默认关闭；开启后工作流运行停在等待决定，接受/拒绝后才写入最终状态，需修改可发起可追踪的返工运行。':
    'Off by default; when on, workflow runs stop to wait for a decision, finalize only after accept/reject, and needs-changes can start a traceable rework run.',
  '决定等待超时（分钟）': 'Decision wait timeout (minutes)',
  超时后动作: 'Action on timeout',
  超时后取消运行: 'Cancel run on timeout',
  超时后按原判定收尾: 'Finalize with original verdict on timeout',
  '默认 30 分钟；0 表示不限等待；范围 1 分钟–7 天（10080 分钟）。超时后不会伪造用户确认。':
    'Default 30 minutes; 0 means no limit; range 1 minute to 7 days (10080 minutes). A timeout never fabricates a user confirmation.',
  '决定闸门已超时（未记录用户确认）': 'Decision gate timed out (no user confirmation recorded)',
  '等待用户决定超时（{minutes} 分钟），已自动取消运行':
    'Decision gate timed out ({minutes} min); run cancelled automatically',
  '等待用户决定超时（{minutes} 分钟），未记录用户确认，按原判定收尾':
    'Decision gate timed out ({minutes} min); no user confirmation recorded, finalized with the original verdict',
  安全与资源边界: 'Safety and resource boundaries',
  基线: 'Baseline',
  沙箱隔离: 'Sandbox isolation',
  沙箱网络: 'Sandbox network',
  '未隔离（网络不受限）': 'Not isolated (network unrestricted)',
  资源上限: 'Resource limits',
  '内存 {memory} MB · 进程 {tasks} · CPU {cpu}%': 'Memory {memory} MB · tasks {tasks} · CPU {cpu}%',
  '未启用（0 = 不限）': 'Not enabled (0 = unlimited)',
  运行预算: 'Run budget',
  '策略 {policy} · 已设置上限': 'Policy {policy} · limits configured',
  '策略 {policy} · 未设置上限': 'Policy {policy} · no limits configured',
  历史保留: 'History retention',
  '侧栏显示 {shown} 条 · 磁盘保留 {kept} 条': 'Sidebar shows {shown} · disk keeps {kept}',
  完全访问开关: 'Full access switch',
  '已允许为单次任务申请（高风险）': 'Allowed per-run on request (high risk)',
  '已启用推荐安全基线（{at}），可随时恢复启用前设置。':
    'Recommended safety baseline enabled ({at}); you can restore the previous settings at any time.',
  '推荐安全基线：沙箱优先 + 运行预算上限 + 关闭高风险开关；不会删除现有数据。':
    'Recommended baseline: sandbox prefer + run budget limits + risky switches off; existing data is never deleted.',
  输出超过上限: 'Output exceeded the limit',
  '单步输出超过 2 MB 上限，进程已被终止（不是模型没答）：让执行者把长结果写入工作区文件并只回报路径与摘要，或拆成更小的步骤后重试。':
    'A single step exceeded the 2 MB output limit and was terminated (the model did not fail to answer): ask the executor to write long results to a workspace file and report only the path and summary, or split the step and retry.',
  '触发了服务限流：稍等片刻再重试，或降低同时发起的任务数。':
    'Rate limited: wait a moment and retry, or reduce concurrent tasks.',
  '网络连接抖动或中断：检查网络/代理后重试；仍失败时查看技术详情。':
    'Network hiccup or interruption: check the network/proxy and retry; see technical details if it still fails.',
  '执行进程异常退出：查看技术详情与步骤卡片里的错误/原始输出，再重试。':
    'The executor process exited abnormally: check the technical details and the error/raw output on the step card, then retry.',
  '输入超过模型上下文上限：缩短指令/材料，或换更大上下文的模型后重试。':
    'Input exceeded the model context limit: shorten the prompt/materials or switch to a larger-context model and retry.',
  '模型名不被接受或不可用：到 Harness 详情检查模型名与接口配置，再重新运行自检。':
    'The model name is not accepted or unavailable: check the model and endpoint in Harness details, then run the self-check again.',
  '启动参数不被这个 CLI 接受：到 Harness 详情修正参数模板后重试。':
    'This CLI does not accept the launch arguments: fix the argument template in Harness details and retry.',
  '运行已被用户或父任务停止：需要继续时重新发送，或对失败的步骤发起重跑/返工。':
    'The run was stopped by the user or a parent task: send it again, or rerun/rework the failed steps.',

  /* 批次 4：话题上下文 / 材料分块 / 输出上限 / 日志诊断 / 自动更新 */
  话题上下文: 'Topic context',
  '自动检查更新（启动后与每日静默检查，不自动安装）':
    'Check for updates automatically (after startup and daily; never installs automatically)',
  日志与诊断: 'Logs and diagnostics',
  '打包版默认把服务端关键事件写入数据目录 logs/ 的滚动日志（已脱敏、限额轮转）；诊断包只在本机生成，不自动上传。':
    'Packaged builds write key server events to rolling logs under the data directory logs/ (redacted, size-limited); diagnostics bundles are generated locally and never uploaded automatically.',
  导出诊断包: 'Export diagnostics',
  清空日志: 'Clear logs',
  '单步输出展示上限（KB，100–2000）': 'Per-step display output limit (KB, 100–2000)',
  上一页: 'Previous page',
  下一页: 'Next page',
  '从第 {n} 轮分叉：复制此前历史到新话题，可修改这一轮后重发（原话题不变）':
    'Fork from turn {n}: copies earlier history into a new topic and lets you edit and resend this turn (the original topic stays unchanged)',
  从这一轮分叉: 'Fork from this turn',
  '例如：所有输出使用中文；不要修改工作区外文件':
    'For example: answer in Chinese; do not modify files outside the workspace',
  保存上下文设置: 'Save context settings',
  分叉并重发: 'Fork and resend',
  '分叉自话题 {thread} 第 {turn} 轮（已复制此前 {n} 轮历史）':
    'Forked from topic {thread} at turn {turn} (copied {n} earlier turns)',
  '分块注入 {injected}/{total} 段（省略 {omitted} 段）':
    'Chunk injection {injected}/{total} sections ({omitted} omitted)',
  包含已落盘的溢出部分: 'Includes spilled overflow saved to disk',
  '发现新版本 {version}': 'New version available: {version}',
  取消锁定: 'Unlock',
  '只删除数据目录 logs/ 下的滚动日志文件，不影响运行记录、审计或配置。':
    'Only deletes rolling log files under the data directory logs/; run records, audit logs, and configuration are untouched.',
  '固定约束（每行一条，最多 8 条；优先保留并计入截断说明）':
    'Pinned constraints (one per line, up to 8; kept first and counted in truncation notes)',
  在当前步骤全文中搜索关键词: 'Search the full step output',
  完整内容受记录上限限制: 'Full text is limited by the record size cap',
  '将注入 {injected}/{total} 轮；省略 {omitted} 轮；锁定 {locks} 轮；固定约束 {pins} 条':
    'Will inject {injected}/{total} turns; {omitted} omitted; {locks} locked; {pins} pinned constraints',
  '已从第 {n} 轮分叉出新话题。': 'Forked a new topic from turn {n}.',
  '已保存话题上下文设置。': 'Topic context settings saved.',
  '已导出诊断包。': 'Diagnostics bundle exported.',
  已注入: 'Injected',
  '已注入（摘要截断）': 'Injected (summarized)',
  '已清空 {n} 个日志文件。': 'Cleared {n} log file(s).',
  '已清空日志。': 'Logs cleared.',
  已省略: 'Omitted',
  已锁定但预算不足: 'Locked but over budget',
  已锁定并注入: 'Locked and injected',
  '指令不能为空。': 'Prompt cannot be empty.',
  搜索全文: 'Search full text',
  '搜索到 {n} 处匹配': '{n} match(es) found',
  '未检测到 OCR 引擎（tesseract），图片不会自动识别文字；可自行安装并加入 PATH 后重试（不会自动下载）。':
    'OCR engine (tesseract) not detected; images will not be OCRed automatically. Install it yourself and add it to PATH to retry (it is never downloaded automatically).',
  查看全文: 'View full text',
  查看完整输出: 'View full output',
  '正在生成诊断包…': 'Generating diagnostics bundle…',
  '正在读取全文…': 'Loading full text…',
  没有找到匹配: 'No matches found',
  清空: 'Clear',
  '清空本机应用日志文件？': 'Clear local application log files?',
  '第 {from}–{to} 字符 / 共 {total} 字符': 'chars {from}–{to} / {total} total',
  '自动检查发现新版本 {version}（当前 {current}）；点「检查更新」确认并选择是否更新（不会自动安装）。':
    'Automatic check found a new version {version} (current {current}); click Check for updates to confirm and choose whether to update (never installs automatically).',
  '落盘溢出达到硬上限，已终止': 'Spilled overflow hit the hard limit and was terminated',
  记录本身已截断: 'The record itself was truncated',
  '诊断包已导出到本地下载（未上传、已脱敏，仍请自行检查后再分享）。':
    'Diagnostics bundle downloaded locally (not uploaded, redacted; review before sharing).',
  '输出超过 {n} 字展示上限，后续内容已落盘（可点「查看全文」分页查看）':
    'Output exceeded the {n}-char display limit; later content was spilled to disk (use View full text to page through)',
  '输出超过 {n} 字展示上限，超出部分未保留（建议让 Agent 写入工作区文件并只回报路径与摘要）':
    'Output exceeded the {n}-char display limit and the excess was not kept (ask the Agent to write a workspace file and report only its path and summary)',
  '发送时若本轮指令或材料较长，会按剩余命令行预算进一步整轮省略。':
    'If this turn prompt or materials are long, whole older turns may be omitted further based on the remaining command-line budget.',
  锁定轮次: 'Lock turn',
  '音视频暂不支持，请先转成文本': 'Audio/video is not supported yet; convert it to text first',

  /* ── P1-3 阶段 A1：成本可控闭环（上限 / 累计 / 预检 / 历史参考） ── */
  'Token 用量上限': 'Token usage limit',
  '费用上限（USD）': 'Cost limit (USD)',
  'Token 与费用上限只对会回报 usage 的 Harness 生效；不回报用量的 Harness 这一项不可控（不会按字符数估算）。留空表示不限。':
    'Token and cost limits only apply to harnesses that report usage; for harnesses that do not report usage this limit is uncontrollable (usage is never estimated from characters). Leave empty for no limit.',
  '项目默认预算（可选）': 'Project default budget (optional)',
  '只作用于这个项目/工作目录的新运行；本次请求或模板显式给出的上限优先。默认项目即当前工作区的默认预算。':
    'Applies only to new runs in this project/working directory; limits explicitly given in the request or template take precedence. The default project is the current workspace default budget.',
  '不回报 Token/费用的 Harness 对应项不可控；累计按 UTC 自然周/月汇总，只有回报的数据计入，不可得显示未知。周期剩余 = 项目默认上限 − 本周期累计（仅作参考，单次运行仍按自身预算执行）。':
    'Limits on token/cost are uncontrollable for harnesses that do not report them; totals are aggregated by UTC calendar week/month, only reported data is counted, and unavailable data is shown as unknown. Period remaining = project default limit minus current-period total (for reference only; each run still follows its own budget).',
  '{n} 字': '{n} chars',
  '未知（不可得）': 'Unknown (not available)',
  '（已用尽）': ' (exhausted)',
  本周累计: 'This week',
  本月累计: 'This month',
  本周剩余: 'Remaining this week',
  本月剩余: 'Remaining this month',
  周期剩余: 'Period remaining',
  '口径：按 UTC 自然周/月汇总；只有 Harness 回报的 Token/费用计入（分实测/估算/未知）；周期剩余 = 项目默认上限 − 本周期累计，仅作参考，单次运行仍按自身预算执行。':
    'Basis: aggregated by UTC calendar week/month; only token/cost reported by harnesses is counted (measured/estimated/unknown); period remaining = project default limit minus current-period total, for reference only, and each run still follows its own budget.',
  '{runs} 次 · Token {tokens} · 费用 {cost} · 耗时 {duration}':
    '{runs} runs · Token {tokens} · Cost {cost} · Duration {duration}',
  '未设置项目默认上限（仅累计展示）': 'No project default limit set (totals only)',
  成本预检: 'Cost preflight',
  '暂时不可用：{reason}': 'Temporarily unavailable: {reason}',
  '本次上限：{label}': 'Limit: {label}',
  本次预算: 'Run budget',
  '未设置上限（可在设置中配置）': 'No limit set (configure in Settings)',
  'Token 上限不可控': 'Token limit uncontrollable',
  '所选 Harness 都不回报 Token 用量': 'None of the selected harnesses report token usage',
  '不回报 usage 的 Harness 对应上限不可控；不会按字符数估算':
    'Limits on token/cost are uncontrollable for harnesses that do not report usage; usage is never estimated from characters',
  'Token 上限仅部分可控': 'Token limit only partially controllable',
  '不回报 Token 的 Harness 不会触发这一项': 'Harnesses that do not report tokens cannot trigger this limit',
  费用上限不可控: 'Cost limit uncontrollable',
  '所选 Harness 都不回报费用': 'None of the selected harnesses report cost',
  费用上限仅部分可控: 'Cost limit only partially controllable',
  '不回报费用的 Harness 不会触发这一项': 'Harnesses that do not report cost cannot trigger this limit',
  '{name}：不回报 Token 与费用': '{name}: does not report tokens or cost',
  '{name}：不回报 Token': '{name}: does not report tokens',
  '{name}：不回报费用': '{name}: does not report cost',
  'usage 不可控': 'Usage uncontrollable',
  '（基于历史记录，仅参考、不构成承诺）':
    ' (based on historical records; for reference only, not a guarantee)',
  '同类运行 {n} 次': 'Similar runs: {n}',
  '耗时 {min}–{max}': 'Duration {min}–{max}',
  'Token {min}–{max}': 'Token {min}–{max}',
  '费用 {min}–{max}': 'Cost {min}–{max}',
  没有可用的耗时或用量数据: 'No usable duration or usage data',
  历史参考: 'History reference',
  '暂无同类历史运行，无法给出耗时/用量参考':
    'No similar historical runs yet; duration/usage reference is unavailable',
  '暂无同类历史运行（基于历史记录，仅参考、不构成承诺）。':
    'No similar historical runs yet (based on historical records; for reference only, not a guarantee).',
  '同类历史运行 {n} 次（基于历史记录，仅参考、不构成承诺）。':
    'Similar historical runs: {n} (based on historical records; for reference only, not a guarantee).',
  本次预算上限: 'Effective run budget',
  '本次未设置预算上限。': 'No run budget limits are set.',
  '这些 Harness 不回报部分或全部 usage，对应上限不可控：{names}':
    'These harnesses do not report some or all usage, so the matching limits are uncontrollable: {names}',

  /* ── C3：事件窗口按需落盘（默认关闭） ── */
  事件窗口按需落盘: 'Persist event window on demand',
  事件落盘: 'Persist events',
  '开启后将状态事件追加写入数据目录（默认关闭）':
    'When enabled, state events are appended to the data directory (off by default)',
  '单 run 事件条数上限': 'Events per run limit',
  '单 run 事件字节上限（MB）': 'Event bytes per run limit (MB)',
  '默认关闭；范围 200–20000 条、0.25–8 MB（256 KB–8 MB），非法回落默认（5000 条 / 2 MB）。只追加脱敏后的状态事件，不保存提示词、输出、命令行或环境变量；达到上限停止并标记截断。':
    'Off by default; ranges 200–20000 events and 0.25–8 MB (256 KB–8 MB), invalid values fall back to defaults (5000 events / 2 MB). Only redacted state events are appended; prompts, outputs, command lines and environment variables are never saved. Writing stops and is marked truncated once a limit is reached.',
  开启事件落盘: 'Persist events',
  关闭事件落盘: 'Stop persisting events',
  '事件落盘：已开启（本运行）': 'Event persistence: on (this run)',
  '事件落盘：已关闭（本运行）': 'Event persistence: off (this run)',
  '事件落盘：跟随全局设置（开启）': 'Event persistence: follows global setting (on)',
  '事件落盘：关闭（默认）': 'Event persistence: off (default)',
  切换事件落盘: 'Toggle event persistence',
  '运行已结束：已回填当前事件窗口，不会继续写入':
    'Run finished: current event window was backfilled and no further events will be written',
  已开启本运行事件落盘: 'Event persistence enabled for this run',
  '已关闭本运行事件落盘（已有事件文件保留）':
    'Event persistence disabled for this run (existing event file kept)',

  /* ── C1：话题上下文引用（工作区文件 + 范围知识检索） ── */
  '引用 {refs} 条；参考索引占用 {used}/{max} 字符':
    '{refs} reference(s); reference index uses {used}/{max} chars',
  已截断: 'Truncated',
  移除引用: 'Remove reference',
  未解析: 'Not resolved',
  '上下文引用（最多 6 条；仅保存路径/查询元数据，不保存正文）':
    'Context references (up to 6; only path/query metadata is stored, never file or knowledge bodies)',
  '相对工作区的文件路径，如 docs/notes.md': 'Workspace-relative file path, e.g. docs/notes.md',
  添加文件引用: 'Add file reference',
  '请填写相对工作区的文件路径。': 'Enter a workspace-relative file path.',
  '检索当前项目/工作区/话题范围内的知识': 'Search knowledge scoped to the current project/workspace/topic',
  添加知识引用: 'Add knowledge reference',
  '请填写知识检索查询。': 'Enter a knowledge search query.',
  '文件：{path}': 'File: {path}',
  '知识：{query}': 'Knowledge: {query}',
  工作区内的文件不存在或不可读: 'The file does not exist or is unreadable in the workspace',
  '文件内容像二进制，拒绝作为文本引用': 'The file looks binary; refused as a text reference',
  '文件超过引用大小上限，拒绝读取': 'The file exceeds the reference size limit; refused',
  这类文件不做文本抽取: 'This kind of file is not extracted as text',
  这类敏感文件禁止作为话题引用: 'Sensitive files cannot be used as topic references',
  文件路径不合法: 'Invalid file path',
  '引用路径不能是符号链接或 Junction': 'Reference paths cannot be symlinks or junctions',
  文件不在本次运行的工作目录内: 'The file is outside this run working directory',
  只能引用普通文件: 'Only regular files can be referenced',
  运行工作目录不可用: 'Run working directory is unavailable',
  引用文件没有可注入的文本内容: 'The referenced file has no text to inject',
  知识存储未初始化: 'Knowledge store is not initialized',
  当前范围内没有检索到知识: 'No knowledge matched in the current scope',
  知识检索失败: 'Knowledge search failed',
  缺少可用的知识检索范围: 'No usable knowledge scope',
  '参考索引超出长度预算，未注入': 'Reference index exceeded the length budget and was not injected',
  '长度预算紧张：仅列出索引，未注入摘录': 'Tight length budget: index only, no excerpts injected',
  '文件超过前缀上限，仅读取前缀': 'The file exceeds the prefix limit; only its prefix was read',
  仅注入了按相关性选出的部分摘录:
    'Only the most relevant excerpts were injected (the original file/knowledge stays authoritative)',
  长度预算只够注入部分摘录: 'The length budget only allowed part of the excerpts',
  '硬链接别名可能把工作区外或敏感内容带进上下文，禁止作为话题引用':
    'Hard-link aliases could bring content from outside the workspace or sensitive files into context; not allowed as topic references',
  '文件在校验与读取之间被替换，已拒绝读取（请重试）':
    'The file was replaced between validation and reading; refused (please retry)',
  '请求的行范围超出已读取的 20000 字前缀':
    'The requested line range is beyond the 20000-character prefix that was read',

  /* ── v2.4.1 总审计修复补充文案（P1-05/P1-04/P2 系列） ── */
  '该 CLI 没有回报 token 用量': 'This CLI did not report token usage',
  '没有用量数据，无法计算费用': 'No usage data; cost cannot be computed',
  '按字符数估算，不是 CLI 回报的真实用量':
    'Estimated from character count, not measured usage reported by the CLI',
  '按单价估算，不是账单金额': 'Estimated from unit price, not an actual bill',
  'Harness 回报的 token 用量': 'Token usage reported by the Harness',
  'Harness 回报的费用': 'Cost reported by the Harness',
  '只有 Token 回报、没有价格数据，费用未知':
    'Only tokens were reported and no pricing data exists; cost is unknown',
  'Codex 回报的 token 用量': 'Token usage reported by Codex',
  'Aider 回报的 token 用量': 'Token usage reported by Aider',
  'Aider 估算的费用，不是账单金额': 'Cost estimated by Aider, not an actual bill',
  峰值并发: 'Peak concurrency',
  '{label} {value} / {total}（{percent}%）': '{label} {value} / {total} ({percent}%)',
  '输出超过上限：让执行者把长结果写入工作区文件并只回报路径与摘要，或拆成更小的步骤后重试':
    'Output exceeded the limit: have the executor write long results to workspace files and report only paths and a summary, or split the task into smaller steps and retry',
  任务已被取消: 'Task was cancelled',
  打开重跑失败步骤: 'Open rerun failed steps',
  正常: 'Normal',
  确认性回答被过滤: 'Confirmed answer was filtered out',
  '代码围栏未通过安全校验，回答被过滤': 'Code fence failed the safety check; answer was filtered out',
  暂定回答被丢弃: 'Tentative answer was discarded',
  '重复的 stderr 诊断被过滤': 'Duplicate stderr diagnostics were filtered out',
  回答被展示过滤丢弃: 'Answer was discarded by the display filter',
  '· 已落盘（达到上限，较早事件未保留）': '· saved to disk (limit reached; earlier events were not kept)',
  '· 已落盘': '· saved to disk',
  '· 落盘失败：{reason}': '· save failed: {reason}',
  '无法写入事件文件，请检查数据目录是否可写':
    'cannot write the event file; check that the data directory is writable',
  已有事件文件损坏或不可读: 'the existing event file is corrupted or unreadable',
  尚未生成事件文件: 'no event file has been created yet',
  '已请求开启本运行事件落盘，但落盘失败：{reason}':
    'Requested event persistence for this run, but saving failed: {reason}',
  '已开启本运行事件落盘（已达到保留上限，较早事件未保留）':
    'Event persistence enabled for this run (limit reached; earlier events were not kept)',
  '原始输出文件超过大小上限，无法在查看器中打开；这是文件过大被拒绝读取，不是没有保存。':
    'The saved raw output file is too large to open in the viewer; it was refused for exceeding the size limit, not missing.',
  '（第 {from}–{to} 行）': '(lines {from}–{to})',
  '（参考引用 {total} 条因单条指令长度上限未注入）':
    '({total} reference(s) were not injected due to the per-instruction length limit)',
  '（参考索引预算紧张：仅列出 {included} 条引用的路径/知识索引，未注入摘录）':
    '(Tight reference index budget: only paths/knowledge indexes for {included} reference(s) are listed, without excerpts)',
  '；另有 {omitted} 条因长度预算未注入': '; {omitted} more were not injected due to the length budget',
  '（另有 {omitted} 条参考引用因长度预算未注入）':
    '({omitted} other reference(s) were not injected due to the length budget)',
  相对工作区的文件路径: 'Workspace-relative file path',
  '起始行（可选）': 'Start line (optional)',
  '结束行（可选）': 'End line (optional)',
  '行范围不合法：起始行必须是不小于 1 的整数，且不能大于结束行。':
    'Invalid line range: the start line must be an integer ≥ 1 and must not be greater than the end line.',
  知识引用检索查询: 'Knowledge reference search query',
  知识类型: 'Knowledge type',
  全部阶段: 'All stages',
  核验状态: 'Verification status',
  全部状态: 'All statuses',
  '话题：{name}': 'Topic: {name}',
  '已更新知识条目。': 'Knowledge entry updated.',
  确认条目: 'Confirm entry',
  退回草稿: 'Return to draft',
  标为已验证: 'Mark as verified',
  存疑: 'Dispute',
  改判: 'Reclassify',
  修改知识内容: 'Edit knowledge content',
  保存修改: 'Save changes',
  '知识内容不能为空。': 'Knowledge content cannot be empty.',
  '只显示所选范围（项目 / 工作空间 / 话题 / 运行）内的知识，不跨项目合并。':
    'Only knowledge within the selected scope (project / workspace / topic / run) is shown; projects are never merged.',
  阶段: 'Stage',
  起始时间: 'Start time',
  结束时间: 'End time',
  按项目筛选: 'Filter by project',
  全部项目: 'All projects',
  起始日期: 'Start date',
  结束日期: 'End date',
  导入模板: 'Import template',
  导出模板: 'Export template',
  复制模板: 'Copy template',
  '先保存或选择一个模板再导出。': 'Save or select a template before exporting.',
  '已导出模板。': 'Template exported.',
  '先保存或选择一个模板再复制。': 'Save or select a template before copying.',
  '当前修改还没保存，复制会丢失这些改动。':
    'The current changes are unsaved; copying will discard those changes.',
  '已复制模板「{name}」': 'Copied template "{name}"',
  '当前修改还没保存，导入模板会丢失这些改动。':
    'The current changes are unsaved; importing a template will discard those changes.',
  '导入失败：文件不是合法的 JSON。': 'Import failed: the file is not valid JSON.',
  '已导入模板「{name}」（名称重复，已自动改名）':
    'Imported template "{name}" (name duplicated; renamed automatically)',
  '已导入模板「{name}」': 'Imported template "{name}"',
  '参与 Agent 上限': 'Max agents',
  '输出总量上限（字）': 'Max output (chars)',

  /* ── 阶段 D 批次 10：Git/PR 草稿、模板检索/示例筛选/恢复旧版 ── */
  'PR 摘要草稿': 'PR summary draft',
  '显示 Git 状态': 'Show Git status',
  '草稿仅用于手动复制到 PR；不会自动 commit、push 或创建 PR。内容已脱敏。':
    'This draft is only for copying into a PR manually; it will not auto commit, push, or create a PR. Content is redacted.',
  复制草稿: 'Copy draft',
  '下载 .md': 'Download .md',
  'Git 状态不可用（{reason}）': 'Git status unavailable ({reason})',
  '（detached HEAD）': '(detached HEAD)',
  '（未知）': '(unknown)',
  '分支：{branch} · HEAD：{head} · {dirty}': 'Branch: {branch} · HEAD: {head} · {dirty}',
  '有未提交改动（{n} 项）': 'Uncommitted changes ({n})',
  工作区干净: 'Working tree clean',
  '正在加载 PR 摘要草稿…': 'Loading PR summary draft…',
  '已复制 PR 摘要草稿': 'PR summary draft copied',
  'PR 摘要草稿已下载': 'PR summary draft downloaded',
  搜索模板: 'Search templates',
  全部领域: 'All domains',
  全部风险: 'All risks',
  全部标签: 'All tags',
  标签: 'Tags',
  '逗号分隔；用于模板检索与筛选': 'Comma-separated; used for template search and filtering',
  没有匹配的模板: 'No matching templates',
  搜索示例: 'Search examples',
  全部类别: 'All categories',
  没有匹配的示例: 'No matching examples',
  '示例 v{v}': 'Example v{v}',
  '版本备注（可选）': 'Version note (optional)',
  恢复为新版本: 'Restore as new version',
  '从版本 v{v} 恢复为新版本？': 'Restore v{v} as a new version?',
  '会生成一个新版本，历史记录不会被改写。':
    'A new version will be created; history records will not be rewritten.',
  已从旧版本恢复为新版本: 'Restored old version as a new version',
  '恢复旧版本会丢失当前未保存的修改。': 'Restoring an old version will discard the current unsaved changes.',
  'Git 状态开关仅影响此处预览；草稿 Markdown 始终包含 Git 状态。':
    'The Git status toggle only affects this preview; the draft Markdown always includes Git status.',

  /* ── C1 结构化交接黑板 v1：类型/状态/证据/冲突与人工裁决 ── */
  主张: 'Claim',
  决定: 'Decision',
  待办: 'Todo',
  复核问题: 'Review finding',
  未决问题: 'Open question',
  交接类型: 'Handoff kind',
  全部交接类型: 'All handoff kinds',
  条目状态: 'Entry status',
  冲突状态: 'Conflict state',
  全部冲突: 'All conflict states',
  无冲突: 'No conflict',
  未决冲突: 'Unresolved conflict',
  冲突已裁决: 'Conflict resolved',
  待处理: 'Open',
  已认领: 'Claimed',
  已支持: 'Supported',
  已反驳: 'Refuted',
  已解决: 'Resolved',
  已作废: 'Superseded',
  受阻: 'Blocked',
  解决冲突: 'Resolve conflict',
  关闭条目: 'Close entry',
  作废条目: 'Supersede entry',
  '角色：{role}': 'Role: {role}',
  '任务：{task}': 'Task: {task}',
  '第 {round} 轮': 'Round {round}',
  '冲突：{ids}': 'Conflicts: {ids}',
  '替代：{ids}': 'Supersedes: {ids}',
  '相关：{ids}': 'Related: {ids}',
  '已由 {by} 裁决': 'Resolved by {by}',
  '发现 {n} 条未决冲突，需要人工裁决。': '{n} unresolved conflict(s) found; human resolution required.',
  知识裁决: 'Knowledge decision',
  '{done}/{total} 完成': '{done}/{total} done',
  '{n} 失败': '{n} failed',
  '{n} 条发现': '{n} findings',
  '{n} 毫秒': '{n} ms',
  交接条目: 'Handoff entries',
  全屏画布: 'Fullscreen canvas',
  '共 {n} 个产物，仅显示前 {shown} 个。': '{n} artifacts in total; showing the first {shown}.',
  关闭检查器: 'Close inspector',
  加载失败: 'Failed to load',
  历史回合图: 'Earlier turn graph',
  '原始输出是脱敏后、展示过滤前的本地文本；按需在查看器中打开，不随检查器缓存传输。':
    'Raw output is local text after redaction and before display filtering; it opens on demand in the viewer and is not transferred with the inspector cache.',
  发现: 'Findings',
  '发送任务后，右侧会实时显示每个节点的状态。': 'Send a task and each node’s status will appear here live.',
  只读查看: 'Read-only view',
  可用命令: 'Available commands',
  命令面板: 'Command palette',
  '复核 {status}': 'Review {status}',
  '复核 {status} · {n} 个问题': 'Review {status} · {n} issues',
  '复核历史结论：{list}': 'Review history: {list}',
  失败节点: 'Failed node',
  失败诊断与下一步: 'Failure diagnosis and next step',
  定位到对话: 'Locate in conversation',
  实时执行图: 'Live execution graph',
  审批: 'Approval',
  对话与画布: 'Conversation and canvas',
  '对话区占 {n}%': 'Conversation pane {n}%',
  展开画布: 'Expand canvas',
  并行: 'Parallel',
  当前没有可操作的预算授权按钮: 'No budget action button is available right now',
  当前没有可查看的节点: 'No node to inspect right now',
  思考过程: 'Thinking',
  '打开原始输出与 stderr': 'Open raw output and stderr',
  打开预算授权: 'Open budget approval',
  执行图: 'Execution graph',
  执行图会出现在这里: 'The execution graph will appear here',
  折叠画布: 'Collapse canvas',
  '搜索命令或动作…': 'Search commands or actions…',
  '无法加载执行图：{reason}': 'Could not load the execution graph: {reason}',
  '无法加载节点明细：{reason}': 'Could not load node details: {reason}',
  旧模式推导视图: 'Derived view of a legacy mode',
  暂无失败节点: 'No failed node',
  暂无运行中节点: 'No running node',
  检查器页签: 'Inspector tabs',
  '正在加载执行图…': 'Loading execution graph…',
  '正在加载节点明细…': 'Loading node details…',
  没有匹配的命令: 'No matching command',
  画布: 'Canvas',
  画布工具: 'Canvas tools',
  '第 {n} 轮 · {state}': 'Turn {n} · {state}',
  等待批准: 'Waiting for approval',
  节点检查器: 'Node inspector',
  '该节点有审批闸门：等待批准后才能继续（节点操作将在后续批次提供）。':
    'This node has an approval gate and must be approved before continuing (node actions arrive in a later batch).',
  '该节点还没有可查看的原始输出。': 'This node has no raw output to view yet.',
  '该节点还没有对应的执行步骤（可能尚未开始）。':
    'This node has no execution step yet (it may not have started).',
  调整对话与画布宽度: 'Resize conversation and canvas',
  '运行图（只读）': 'Execution graph (read-only)',
  '运行预算已暂停：请在左侧预算条授权继续或停止。':
    'The run budget is paused: approve or stop it from the budget bar on the left.',
  '这一步没有上下文压缩记录。': 'This step has no context compression record.',
  '这一步的上下文压缩记录（截断显示）。': 'Context compression record for this step (truncated).',
  '这一步还没有可显示的输出。': 'This step has no output to show yet.',
  '这个节点还没有复核记录或发现。': 'This node has no review record or findings yet.',
  '这个节点还没有登记产物。': 'This node has no recorded artifacts yet.',
  '这个节点需要人工处理：复核到修改上限仍未通过，或等待人工确认。':
    'This node needs a person: review hit the revision limit, or it is waiting for human confirmation.',
  退出全屏画布: 'Exit fullscreen canvas',
  适配: 'Fit',
  选择历史回合: 'Choose an earlier turn',
  隐藏画布: 'Hide canvas',
  顺序: 'Sequential',
  多轮: 'Multi-round',
  规划: 'Planned',
  上下文记录: 'Context record',
  '发送任务后，这里会实时显示进度。': 'Progress appears here once you send a task.',
  展开分组: 'Expand group',
  '并行组 {n} · {done}/{total} 完成': 'Parallel group {n} · {done}/{total} done',
  技术信息: 'Technical details',
  收起分组: 'Collapse group',
  '暂无产物。': 'No artifacts yet.',
  '暂无复核记录。': 'No review record yet.',
  '没有上下文记录。': 'No context record.',
  '第 {n} 轮 · {done}/{total} 完成': 'Round {n} · {done}/{total} done',
  '节点尚未开始。': 'This node has not started yet.',
  '还没有输出。': 'No output yet.',
  预算已暂停: 'Budget paused',
  排队中: 'Queued',
  阻塞: 'Blocked',
  输入: 'Input',
  子流程: 'Subflow',
  通过: 'Pass',
  /* ── R1 极简外壳：图标栏 / 收件箱 / 输入区弹出层 ── */
  主导航: 'Main navigation',
  '命令面板（Ctrl+K）': 'Command palette (Ctrl+K)',
  '会话（Ctrl+1）': 'Sessions (Ctrl+1)',
  '模板与流程（Ctrl+2）': 'Templates & flows (Ctrl+2)',
  流程: 'Flow',
  收件箱: 'Inbox',
  自动化总览: 'Automations',
  统计与评分卡: 'Stats & scorecards',
  切换主题: 'Toggle theme',
  筛选: 'Filter',
  筛选会话: 'Filter sessions',
  清除筛选: 'Clear filters',
  最近会话: 'Recent sessions',
  会话与模板: 'Sessions & templates',
  关闭收件箱: 'Close inbox',
  暂无待处理事项: 'Nothing needs attention',
  '有 {n} 个会话可以恢复继续执行。': '{n} sessions can be resumed.',
  未命名会话: 'Untitled session',
  '先打开一个会话再导出。': 'Open a session before exporting.',
  '开始做什么？': 'What should we work on?',
  '描述任务…': 'Describe the task…',
  '选择 Harness': 'Choose harnesses',
  '参与协作的 Harness': 'Harnesses in this run',
  成本与预算: 'Cost & budget',
  关闭成本与预算: 'Close cost & budget',
  暂无成本信息: 'No cost data yet',
  选项: 'Options',
  关闭选项: 'Close options',
  协作方式: 'Collaboration style',
  '请先选择参与协作的 Harness。': 'Choose at least one harness first.',
  '正在更新成本信息…': 'Updating cost data…',
  '正在读取成本信息…': 'Loading cost data…',
  '预算上限：{summary}': 'Budget cap: {summary}',
  '在输入区选择参与协作的 Harness（可用项已默认勾选）；执行者没装好或凭据缺失时，列表会标出状态。':
    'In the composer, choose the harnesses (available ones are checked by default); unavailable or missing-credential harnesses show their status.',
  '在下方描述任务；需要时附带材料、在「选项」里调整汇总/轮数/完全访问等执行选项。输入区左侧的目录按钮可以切换本次工作目录。':
    'Describe the task below; attach materials or open “Options” for summary, rounds and full access. The folder button switches the working directory.',
  '统计与审计在左下「更多 ⋯」菜单的「统计与评分卡」里；审计可按时间范围、类型与关键词筛选，并导出 jsonl。':
    'Stats and audit live in “More ⋯” → “Stats & scorecards”; audit filters by time, type and keyword and exports JSONL.',
  '使用指南（「更多 ⋯」→ 使用指南，或 F1）会逐步框出页面位置；最后一步「准备第一次运行」可以配好工作目录、确认执行者、选择安全边界并挑一个示例任务。':
    'The guide (“More ⋯” → “Guide”, or F1) highlights the relevant area step by step; the last step configures the working directory, harnesses, sandbox and a sample task.',
  '每个 Harness 的模型、启动命令与密钥在输入区 Harness 弹层里点名称打开详情配置；设置页不再重复第二套入口。':
    'Each harness’s model, command and keys are configured from its dialog opened from the composer harness picker; Settings does not duplicate those entries.',
  工作流与实时执行图: 'Workflow and live run graph',
  画布模式: 'Canvas mode',
  添加节点或常用模块: 'Add node or common block',
  更多操作: 'More actions',
  高级编辑: 'Advanced editing',
  模板库: 'Template library',
  关闭模板库: 'Close template library',
  模板操作: 'Template actions',
  导入: 'Import',
  重做: 'Redo',
  即将支持: 'Coming soon',
  '更多节点…': 'More node types…',
  已打开空白流程图: 'Opened a blank flow chart',
  '已打开模板「{name}」': 'Opened template "{name}"',
  '已保存模板「{name}」': 'Saved template "{name}"',
  '校验未通过：{message}': 'Validation failed: {message}',
  '已删除模板「{name}」': 'Deleted template "{name}"',
  '已添加：{label}': 'Added: {label}',
  '已进入高级编辑：可逐节点调整全部字段与连线':
    'Advanced editing on: adjust every field and connection node by node',
  运行草稿: 'Run draft',
  新流程: 'New flow',
  这条改图指令没有生效: 'That graph edit command did not apply',
  '已按对话更新草稿：{summary}': 'Draft updated from chat: {summary}',
  查看节点属性: 'View node properties',
  '画布选中：{title}': 'Canvas selection: {title}',
  已从工作流启动运行: 'Started a run from the workflow',
  空白画布: 'Blank canvas',
  从模板开始: 'Start from a template',
  '描述流程，例如：写方案 → 复核 → 汇总': 'Describe a flow, e.g. draft -> review -> summary',
  用一句话描述流程: 'Describe a flow in one sentence',
  生成: 'Generate',
  '找不到节点：{id}': 'Node not found: {id}',
  连接失败: 'Connection failed',
  '不支持的图改动：{op}': 'Unsupported graph change: {op}',
  '完成这一步任务并说明结果。': 'Complete this step and report the result.',
  需要至少两个不同的执行者来做独立复核: 'Independent review needs at least two different executors',
  加了一步独立复核: 'Added an independent review step',
  '没有找到执行者「{name}」': 'Executor "{name}" not found',
  '还没有复核节点，请先加一步复核': 'No review node yet; add a review step first',
  '没有找到节点「{name}」': 'Node "{name}" not found',
  '右侧还没有节点，请先添加一个节点': 'No node on the right yet; add a node first',
  '已把复核执行者改为 {name}': 'Changed the reviewer to {name}',
  '已把「{title}」的执行者改为 {name}': 'Changed the executor of "{title}" to {name}',
  加了一步任务: 'Added a task step',
  先描述想要的流程: 'Describe the flow you want first',
  没有可用的执行者: 'No available executor',
  '汇总上游结果，给出结论与下一步建议。': 'Summarize upstream results with a conclusion and next steps.',
  '已根据描述生成 {n} 个节点': 'Generated {n} nodes from the description',
  更多设置: 'More settings',
  '节点数量已达到上限（{n}）': 'Node limit reached ({n})',
  '触发器节点将在后续批次接入；当前可在自动化总览创建定时触发器。':
    'Trigger nodes arrive in a later batch; use Automation overview to schedule a trigger for now.',
  '并行任务 A': 'Parallel task A',
  '从同一上游并行完成其中一份工作。': 'Do one share of the work in parallel from the same upstream.',
  '并行任务 B': 'Parallel task B',
  '从同一上游并行完成另一份工作。': 'Do the other share of the work in parallel from the same upstream.',
  请先添加一个任务节点: 'Add a task node first',
  '独立复核上游结果；不通过时返工。': 'Independently review the upstream result and rework on rejection.',
  迭代任务: 'Iteration task',
  '按上游结果迭代改进，直到复核通过或达到轮次上限。':
    'Iterate on the upstream result until review passes or the revision limit is reached.',
  迭代复核: 'Iteration review',
  条件判断: 'Condition',
  成立分支: 'Pass branch',
  '上游输出满足条件时执行这一步。': 'Run this step when the upstream output matches the condition.',
  不成立分支: 'Fail branch',
  '上游输出不满足条件时执行这一步。': 'Run this step when the upstream output does not match the condition.',
  '不支持的操作：{op}': 'Unsupported operation: {op}',
  添加附件: 'Add attachment',
  收起画布: 'Collapse canvas',
  空白流程: 'Blank flow',
  'Harness {n}': 'Harness {n}',
  查看运行图: 'View run graph',
  编辑草稿: 'Edit draft',
  '可复用的任务图：在右侧画布编排，或从侧栏顶部「+」→「从模板开始」打开。':
    'A reusable task graph: edit it on the right canvas, or open it from + at the top of the sidebar → Start from a template.',
  '从侧栏顶部「+」选择新建会话、空白流程或从模板开始；空会话不显示右栏，右侧只在编排流程或运行工作流时展开。':
    'Use + at the top of the sidebar to start a new session, a blank flow, or a template. Empty sessions hide the right pane; it opens only when editing or running a flow.',
  '工作目录在侧栏底部切换；已选 Harness 的多选弹层会显示名称与状态点，旧协作模式等执行选项只在后端兼容保留，不在主界面暴露。':
    'Switch the working directory in the sidebar footer. The Harness picker lists names with status dots; legacy modes and execution options remain backend-compatible only and are not shown in the UI.',
  '在下方描述任务；需要时用 + 号附加文件或文件夹。工作目录在侧栏底部切换。':
    'Describe the task below; use + to attach files or folders when needed. Switch the working directory in the sidebar footer.',
  '点「发送」或按回车；运行后会在右侧展开只读运行画布，左侧保留每轮对话，顶部出现质量、材料、产出、运行工作空间与黑板；「更多」菜单里是续跑、存为模板、分支与导出。':
    'Click Send or press Enter. Running opens a read-only run graph on the right, keeps each turn in the left conversation, and reveals quality, materials, artifacts, workspace, and board actions in the toolbar; More holds resume, save as template, branch, and export.',
  '工作流：从侧栏顶部「+」→「空白流程 / 从模板开始」打开右侧 Workbench；在画布上编排多步任务，模板可以保存、预演、从示例开始。':
    'Workflows: open the right Workbench from + at the top of the sidebar → Blank flow / Start from a template; arrange multi-step tasks on the canvas, save or preview templates, or start from examples.',
  '后端仍保留「完全访问」单次授权能力，但主界面不再暴露对应开关或选项入口，默认保持关闭。':
    'The backend still supports one-time Full access authorization, but the UI no longer exposes a toggle or options entry; it stays off by default.',
  '每个 Harness 的模型、启动命令与密钥在输入区 Harness 弹层里点名称打开详情配置（弹层行只显示名称与状态点）；设置页不再重复第二套入口。':
    'Each Harness model, launch command, and key is configured by clicking its name in the composer Harness picker (rows show only name and status dot); Settings no longer duplicates this entry.',
  '左侧只有一个侧栏：顶部是会话标题与 +（新建会话 / 空白流程 / 从模板开始）、搜索、筛选、折叠；中间是会话列表；底部是工作目录、收件箱与「更多」。':
    'There is a single sidebar: the top row has the Sessions title, + (New session / Blank flow / Start from a template), search, filter, and collapse; the middle lists sessions; the footer holds the working directory, Inbox, and More.',
  '主区是会话：写指令、看运行；选择空白流程或模板时右侧展开工作流画布；自动化总览从侧栏底部「更多」进入，用于配置自动运行。':
    'The main area is the conversation: write prompts and watch runs. Choosing a blank flow or a template opens the workflow canvas on the right; Automation overview lives under More in the sidebar footer for scheduling runs.',
  '侧栏底部「更多 ⋯」→ 使用指南随时打开这份指南；F1 或 ? 也可以，Esc 关闭。':
    'Open this guide anytime from More ⋯ in the sidebar footer; F1 or ? also works, and Esc closes it.',
  'Enter 发送，Shift + Enter 换行；Cmd/Ctrl + Enter 也可以发送；Cmd/Ctrl + K 打开命令面板，Cmd/Ctrl + L 聚焦指令框，Cmd/Ctrl + B 折叠侧栏。':
    'Enter sends, Shift + Enter adds a line, and Cmd/Ctrl + Enter also sends; Cmd/Ctrl + K opens the command palette, Cmd/Ctrl + L focuses the composer, and Cmd/Ctrl + B collapses the sidebar.',
  'Cmd/Ctrl + K 打开命令面板，Cmd/Ctrl + L 聚焦指令框，Cmd/Ctrl + B 折叠侧栏。':
    'Cmd/Ctrl + K opens the command palette, Cmd/Ctrl + L focuses the composer, and Cmd/Ctrl + B collapses the sidebar.',
  '后端仍保留「完全访问」单次授权能力：全局允许开关在设置的权限分类中（默认关闭），输入区不再暴露本次完全访问勾选或选项入口。':
    'The backend still supports one-time Full access: the global enable switch lives under Settings → Permissions (off by default), and the composer no longer exposes a per-task Full access checkbox or options entry.',
  '留空表示沿用当前工作目录；之后可以在侧栏底部的工作目录按钮里随时更换。':
    'Leave blank to keep the current working directory; you can switch it anytime with the working directory button in the sidebar footer.',
  '最多保存 8 个工作目录，先在侧栏底部的工作目录弹窗里移除一个。':
    'Up to 8 working directories can be saved; remove one in the working directory dialog from the sidebar footer first.',
  '发送后会接着这个话题聊，不会新开话题；要换话题请点侧栏顶部「+」新建会话。':
    'Sending continues this topic; to start a new topic use + at the top of the sidebar and choose New session.',
  '模型 · 自动': 'Model · Auto',
  '模型 · 未选': 'Model · None selected',
  '模型 · 已选 {n}': 'Model · {n} selected',
  '模型 · 已选 1': 'Model · 1 selected',
  '模型 · {name}': 'Model · {name}',
  '{label}，点击选择模型': '{label}, click to choose models',
  选择模型: 'Choose models',
  未命名流程: 'Untitled flow',
  搜索: 'Search',
  统计与评分: 'Stats & scores',
  '{p} 个工作区 · {s} 个会话': '{p} workspaces · {s} sessions',
  '留空表示沿用当前工作目录；之后可以在输入框下方的当前目录里随时更换。':
    'Leave blank to keep the current working directory; you can change it later from the directory shown below the input box.',
  '最多保存 8 个工作目录，先在输入框下方的目录选择弹窗里移除一个。':
    'Up to 8 working directories can be saved. Remove one from the directory picker below the input box first.',
  '最左侧是极窄图标栏：顶部品牌标识，中上是会话、收件箱、自动化总览、知识库、统计与评分、环境体检，底部是使用指南、主题与设置。':
    'On the far left is a narrow icon rail: brand mark at the top, then Sessions, Inbox, Automation overview, Knowledge, Stats & scores and Environment check, with Guide, Theme and Settings at the bottom.',
  '旁边是会话侧栏：顶部常驻搜索框，下方是项目分组与会话列表，底部一行显示工作区与会话数量；不再有「更多」菜单。':
    'Next to it is the session sidebar: a persistent search box on top, project groups and sessions below, and one quiet status line with workspace and session counts at the bottom; there is no More menu.',
  '主区顶部只留当前会话标题、新建入口与画布开关；输入面板停在主区底部，输入框下方左侧贴着当前工作目录。':
    'The main header keeps only the current session title, the New entry and the canvas toggle; the composer is docked at the bottom, with the working directory attached below its left edge.',
  '使用指南可点左侧图标栏底部的问号图标，或按 F1 / ? 打开；Esc 关闭。':
    'Open the guide from the help icon at the bottom of the left icon rail, or with F1 / ?; press Esc to close.',
  '可复用的任务图：在右侧 Workbench 编排，或从主区顶部「新建」→「从模板开始」打开。':
    'A reusable task graph: edit it in the right Workbench, or open one from New → Start from template in the main header.',
  '主区顶部「新建」是唯一新建入口：新建会话、空白流程或从模板开始；空会话不显示右栏，右侧只在编排流程或查看运行图时展开。':
    'New in the main header is the single creation entry: new session, blank flow or start from template. Empty sessions show no right pane; it opens only when editing a flow or viewing a run.',
  '输入区右侧的模型选择器默认显示「模型 · 自动」；点开可手动勾选参与模型，列表只显示名称与状态点。':
    'The model picker on the right of the composer shows “Model · Auto” by default; open it to choose models manually, with only names and status dots listed.',
  '当前工作目录贴在输入框下沿左侧，点击即可切换；旧协作模式等执行选项只在后端兼容保留，不在主界面暴露。':
    'The current working directory sits below the input box on the left and can be switched with a click; legacy execution options such as modes remain only for backend compatibility.',
  '自动规划、计划卡与确认门仍在后续 Phase 实现；现在点「发送」仍按现有行为直接运行。':
    'Automatic planning, plan cards and the confirmation gate are still scheduled for a later phase; Send keeps the current behavior for now.',
  '跑第一条任务：确认模型（默认自动）→ 写指令 → 发送；附件用输入区左下角的 + 选择文件或文件夹，也可以直接拖进来。':
    'Start a first task: confirm the model (Auto by default), write a prompt and send. Add files or folders from the + button at the bottom left of the composer, or drag them in.',
  '点开模型选择器可以调整参与模型（可用项已默认勾选）；执行者没装好或凭据缺失时，列表会标出状态。':
    'Open the model picker to adjust participating models (usable ones are preselected); rows flag missing installs or credentials.',
  '点「发送」或按回车；运行后会在右侧展开只读运行画布，左侧保留每轮对话，顶部保留质量、材料、产出、运行工作空间与黑板；运行菜单里是续跑、存为模板、分支与导出。':
    'Click Send or press Enter. A read-only run canvas opens on the right while the left keeps each turn; result actions stay in the header, and the More menu holds resume, save as template, branch and export.',
  '运行中只显示一个主按钮「停止」替换发送；输入框上方不再显示运行中胶囊，可在侧栏切换查看正在运行的会话。':
    'While running, a single primary Stop button replaces Send; there is no running pill above the composer — switch to running sessions from the sidebar.',
  '统计与审计在左侧图标栏的「统计与评分」里；审计可按时间范围、类型与关键词筛选，并导出 jsonl。':
    'Stats and audit live under Stats & scores in the left icon rail; audit filters by range, type and keyword and exports jsonl.',
  '使用指南（左侧图标栏底部的小图标，或 F1）会逐步框出页面位置；最后一步「准备第一次运行」可以配好工作目录、确认执行者、选择安全边界并挑一个示例任务。':
    'The guide (help icon at the bottom of the left rail, or F1) highlights each area step by step; its final step prepares a working directory, harnesses, sandbox and a sample task.',
  '右侧 Workbench 是简化工作流：从主区顶部「新建」→ 空白流程 / 从模板开始打开；编辑态头部只有「添加」「运行」「⋯」，运行态只有「编辑草稿」「⋯」，模板库、版本历史、保存、导入导出、复制删除都收在「⋯」里。':
    'The right Workbench is a simplified workflow editor opened from New → Blank flow / Start from template. The edit header keeps only Add, Run and ⋯; the run header keeps Edit draft and ⋯. Template library, history, save, import/export, copy and delete all live in ⋯.',
  '「添加」菜单提供常用高阶块（任务、复核、条件、汇合等）；选中节点后在检查器里按需调整，更多字段收在「⋯」→ 高级编辑。':
    'The Add menu offers common high-level blocks (task, verify, condition, join and more); select a node to adjust it in the inspector, and open ⋯ → Advanced editing for more fields.',
  '画布工具栏：搜索节点、切换网格、自动布局、缩放、适配全图与适配选中；节点可以拖动，从端口拖出连线；打开编辑态或切换模板会自动适配画布，避免节点被裁切。':
    'Canvas toolbar: search nodes, grid, auto layout, zoom, fit all and fit selection; drag nodes and edges from ports. Opening edit mode or switching templates fits the canvas automatically so nodes are not clipped.',
  '核心交互：画布节点与左侧消息/步骤联选；编辑草稿时可直接在输入框用最小改图指令（如「删除 分析 节点」「把 分析 改成 复核」）让对话改图；运行态是只读运行图，不会改写旧运行快照。':
    'Core interactions: selecting a canvas node links it with messages/steps on the left; while editing a draft, short prompts such as “delete the Analyze node” or “turn Analyze into a Verify node” edit the graph from chat. Run mode is read-only and never rewrites old run snapshots.',
  '自动规划、计划卡与确认门仍在后续 Phase 实现；当前请先手动编排或从模板开始，现在发送仍按现有行为运行。':
    'Automatic planning, plan cards and the confirmation gate are still planned for a later phase; arrange flows manually or start from a template for now, and Send keeps the current behavior.',
  '自动化总览从左侧图标栏的「自动化总览」进入，以右侧抽屉覆盖当前会话（不换页）；触发器可定时、文件变化或外部 HTTP 请求自动跑模板，新建与行内操作都在抽屉内完成。':
    'Open Automation overview from the left icon rail as a right drawer over the current session (no page switch); triggers run templates on a schedule, file changes or external HTTP requests, with creation and row actions inside the drawer.',
  '抽屉行内操作：立即运行按当前配置创建一次运行；暂停/启用切换自动触发；测试只校验模板、执行者、目录与口令，不创建运行；删除移除触发器并保留历史运行。也可在下方表单使用「立即运行 / 停止最近一次 / 测试（不启动）/ 删除」。':
    'Row actions in the drawer: Run now creates one run with the current settings; Pause/Enable toggles automatic triggering; Test validates template, harness, directory and secret without creating a run; Delete removes the trigger while keeping run history. The form below also offers Run now / Stop latest / Test (no run) / Delete.',
  '设置从左侧图标栏底部的齿轮进入（主题也可在图标栏一键切换）；左侧分类目录：常规、运行与执行、数据与历史、工作目录与权限、模型与 Harness、网络与 MCP、关于与更新；顶部搜索可直达设置项，默认隐藏高级设置。':
    'Settings open from the gear at the bottom of the left icon rail (theme also toggles from the rail). Categories: General, Run & execution, Data & history, Workspace & permissions, Models & Harness, Network & MCP, About & updates; search jumps to settings and advanced options stay hidden by default.',
  '每个 Harness 的模型、启动命令与密钥在输入区模型弹层里点名称打开详情配置（弹层行只显示名称与状态点）；设置页不再重复第二套入口。':
    'Open a harness’s model, command and keys from its name in the composer model popover (rows show only name and status dot); Settings does not duplicate that entry.',

  /* ── R5 收口：自动化总览抽屉 / 知识库抽屉 / 工作目录 popover / 单按钮运行态 ── */
  关闭工作目录: 'Close working directory',
  当前目录: 'Current directory',
  关闭自动化总览: 'Close automation overview',
  立即运行: 'Run now',
  关闭测试结果: 'Close test result',
  关闭知识库: 'Close knowledge',
  搜索知识内容: 'Search knowledge',
  更多筛选: 'More filters',
  '{n} 条': '{n} items',
  '{n} 条+': '{n}+ items',
  '下次 · 约 {span}后': 'Next in ~{span}',
  '下次：即将触发': 'Next: due now',
  '你修改了触发器配置，关闭后这些修改会丢失。':
    'You changed the trigger settings; closing will discard these changes.',
  保存并关闭: 'Save and close',
  '切换到工作目录：{path}': 'Switch to working directory: {path}',
  '另有 {n} 个会话正在运行；可在侧栏切换查看或停止，继续发送会新开一条会话。':
    'There are {n} other running sessions; switch to one in the sidebar to view or stop it. Sending again starts a new session.',
  '已切换工作目录：{name}': 'Working directory switched to {name}',
  编辑触发器: 'Edit trigger',
  '还没有自动化，点「新建自动化」创建第一条。':
    'No automations yet. Click “New automation” to create the first.',
  '立即运行：{name}': 'Run now: {name}',
  '暂停：{name}': 'Pause: {name}',
  '启用：{name}': 'Enable: {name}',
  '测试：{name}': 'Test: {name}',
  '删除：{name}': 'Delete: {name}',
  '已启用：{name}': 'Enabled: {name}',
  '已暂停：{name}': 'Paused: {name}',
};

let locale = 'zh';

export function setLocale(next) {
  locale = next === 'en' ? 'en' : 'zh';
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
  }
}

export function getLocale() {
  return locale;
}

/** 只替换调用方显式传进来的占位符，避免把别处的 {prompt} 误当变量。 */
function fill(text, params) {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
  );
}

function platformIsMac() {
  if (typeof window !== 'undefined') {
    const bridge = window && window.icolinkDesktop;
    if (bridge && typeof bridge.platform === 'string') return bridge.platform === 'darwin';
  }
  if (typeof navigator !== 'undefined' && navigator) {
    const platform = String(navigator.platform || '');
    if (platform) return /mac/i.test(platform);
    return /macintosh|mac os x/i.test(String(navigator.userAgent || ''));
  }
  return false;
}

export function t(text, params) {
  const source = String(text ?? '');
  const key = source.trim();
  const mapped = locale === 'en' ? EN[key] : undefined;
  const out = fill(mapped === undefined ? source : mapped, params);
  // 快捷键提示按平台显示：macOS 用 ⌘，Windows / Linux 改写成 Ctrl+。
  return platformIsMac() ? out : out.replace(/⌘/g, 'Ctrl+');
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
