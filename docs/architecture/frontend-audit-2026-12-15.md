# 前端产品级审计：当前设计不合理之处

基线：`main` @ `31e6bcd`（2.0.0-beta.11）· 2026-12-15
范围：`public/`（`index.html` 3,355 行、`styles.css` 6,252 行、`app/`、`workflows/`、`triggers*`、`i18n.js`）、`desktop/` 桥接、`e2e/`。
方法：通读静态结构、控制器与样式；对照 `e2e/shots/` 实拍截图（1440 / 560 / 390、浅色）；对弹窗与按钮逐个人工核对绑定。
本文件只记录**问题与建议**，不改核心工作代码；每条标明是否在本轮已处理。

## 一、总判断：如果从零设计，我不会采用的 10 个做法

1. **把「导航」「当前视图的上下文配置」「历史列表」塞进同一条侧栏列，且平铺无层级。**
   侧栏一屏里同时有：品牌行两个图标（设置、折叠）、三项目的地导航、「会话」的四块（协作模式、Harness、新建会话、最近+项目筛选）。协作模式和 Harness 是**一次会话的配置**，会随目的地切换消失，却占着全局导航下面的永久位置；历史被挤到最底。用户视线要在一列里分辨四种东西的归属。
2. **把空状态做成协作模式海报。**
   空主区中央是一张大插画 +「协作模式 / 广播」+ 一句说明；同一信息在侧栏模式列表里已高亮、在输入框上方 `#mode-hint` 又出现一次。同一屏三处重复，而唯一有用的「下一步该做什么」被压在 10–11px 的小字里。390px 下海报占掉整个屏幕中部。
3. **把一次运行的全部动作平铺成一行等重的文字按钮。**
   有运行时工具栏会依次冒出：质量、材料、产出、续跑、存为模板、分支、工作空间、导出、黑板、帮助、停止，全部 `btn-quiet`，无分组无主次；「停止」排在最右。运行后的四件事（续跑/分支/存为模板/导出）是互斥的低频动作，结果查看的五件事（质量/材料/产出/黑板/汇总）属同一族，现在既不聚合也不分层。
4. **用「工作空间」同时指三件不同的事，用「工作目录」同时指另外三件。**
   见 §五。代码注释里已经出现「『本次工作目录』（workspaceRoots）是设置那一块的对话框，两者不是一回事」——作者自己也知道，但界面照旧。用户看到的是一条提示说「允许目录是边界」，另一个按钮标题写「选择工作目录」，点开弹窗叫「工作空间」，里面第一个字段是「本次工作目录」，第二个是「允许的工作目录，每行一个」。
5. **路径配置全靠手打，没有原生目录选择；选目录的错觉却做得很足。**
   全仓没有 `dialog.showOpenDialog`；`desktop/preload.cjs` 只暴露 4 个窗口动作。输入区有个文件夹 pill（title「选择工作目录」），点开是一个文本表单；首次向导只有「用默认目录」；项目弹窗和导出目录都是裸 `<input type="text">`。同时 onboarding 文案强调「目录选择是边界」——用户极易以为在文件管理器里挑一个目录就等于授权。
6. **打开弹窗不判重，关闭不统一；25 个 `<dialog>` 各写各的。**
   只有 4 个（设置/Harness 详情/添加/工作目录）走 `data-close`；其余 20 个各自 `getElementById('close-xxx').addEventListener(...)`；`save-template-dialog` 完全没有 X。`showSheet()` 直接 `dialog.showModal()` 不判 `open`——对已打开的 dialog 再 `showModal` 会抛 `InvalidStateError`。
7. **长度靠藏，不靠重排。**
   560px 以下 CSS 直接 `.composer-left .check span { display:none }` 与 `.picker > span { display:none }`：截图 560/390 上留下一个**没有标签的已勾选框**和只显示「自动」的 select。用户不知道勾的是什么。
8. **状态语义错位：把「触发器定义」显示成「一次运行」的结果。**
   触发器列表每项右侧写「已完成 / 失败 / 已跳过」并配红绿点——这是上次运行的结果，不是这个触发器当前是否启停；「启用」勾选框却在表单底部和「保存」并排，不点保存是否生效不明确。顶部「立即触发」「停止最近一次」「测试」「删除」四个等重文字按钮，中文里「测试」和「立即触发」的真实区别（是否写运行记录）没有任何提示。
9. **设置是一张 30+ 字段的单列长卷，搜索只覆盖高级组。**
   `applySettingsFilter` 只遍历 `[data-tier="advanced"]`——普通设置组永不参与搜索与命中计数。搜「语言」「主题」时所有普通组仍然全在，命中数只统计高级组。安全风险项（完全访问、自动恢复、沙箱联网、MCP 根目录）与普通项同墙，只靠一段 11px 的 field-note 提示。
10. **工作流画布给面板让位，首屏看不到全图，默认缩放下文字不可读。**
    1080 宽窗口：侧栏 272 + 检查器约 230，画布只剩约 560；`fit` 后 61%（或 91%）缩放，节点正文和分支标签在截图里不可读，选中节点的右侧与首屏左右节点都被裁半。检查器在「模板设置」与「节点」两套层级间原地切换、没有页签；顶部两层工具栏加 9 个控件挤一行；删除在顶栏是普通文字按钮，紧挨保存。

## 二、问题清单

编号规则：`F-` 前端缺陷 / 交互；`D-` 设计/信息架构；`T-` 术语/文案；`A-` 无障碍/自动化可测点。
严重度：**P0** 功能坏或误导；**P1** 明显增加理解成本；**P2** 打磨项。状态：本轮首义＝第一批处理。

### P0

| 编号 | 页面 | 位置 | 问题 | 用户影响 | 修改方案 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| F-01 | 桌面外壳 | `public/app/shell.js:150, 875` | `applyDesktopChrome(desktopBridge)` 被调用两次：模块加载时一次、`createShell().start()` 又一次。每个窗口按钮绑两个 click、`onMaximizedChange` 注册两个订阅、`ready()` 发两次。`toggleMaximize` 是翻转语义，两次 IPC 互相抵消 | **点「最大化」基本无反应**，其余按钮重复发包、状态回调重复执行 | 删掉模块末尾那一次，只保留 `start()` 内、并在函数入口做幂等守卫；回调返回值即退订函数可在重复初始化时清理 | 已完成（本批） |
| F-02 | 设置 | `public/app/controllers/settings.js:535-564` | 搜索/筛选只遍历 `[data-tier="advanced"]`；普通组既不参与匹配也不被隐藏；命中数只统计高级组 | 搜任何常用项（语言、主题、预算、保留条数）都「没有匹配」，体验自相矛盾 | 遍历全部 `section.field-group`（`data-search-scope` 可选），无查询时仅高级组受「显示高级设置」控制；有查询时按命中显隐并计数；清空恢复 | 已完成（本批） |
| F-03 | 主区（窄屏） | `public/styles.css:2949-2962` | ≤560px 把 composer 里 `.check span`、`.picker > span` 藏掉 | 560/390 下「结束后汇总」变成无标签复选框、「汇总者」变成无标签下拉 | 不藏标签：允许 `composer-left` 换行（`flex-wrap`），或改图标+aria-label 的紧凑呈现但保留可见可辨的标识 | 已完成（收尾：视觉矩阵新增项目/运行目录/运行失败态截图（含 760）；真实 LLM 活跃态仍走 visual-run.mjs） |
| F-04 | 保存为模板弹窗 | `public/index.html:3319-3328` | 头部没有关闭 X（其他 23 个普通 dialog 都有） | 与全站弹窗约定不一致，鼠标用户只能找底部取消 | 头部加 `data-close` 的 X；`close` 事件里 `returnValue !== 'ok'` 已有保护 | 已完成（本批） |
| F-05 | 全部弹窗 | `public/app.js:527-535` | `showSheet()` 不判 `dialog.open` 直接 `showModal()`；对已打开 dialog 会抛 `InvalidStateError` | 快速双击入口或列表项重绘时未捕获异常，弹窗打不开 | `if (dialog.open) return;` 再 `showModal()`；`hideSheet` 保持 | 已完成（本批） |
| F-06 | 全部弹窗 | `index.html` 各 dialog、`app/controllers/*.js` | 关闭绑定分散在 15 个文件；只有 4 个 `data-close`；`materials-dialog` 的 blob 预览只在两个关闭按钮里释放，Esc 原生关闭（`cancel`）不释放 | 入口重复/漏绑时无守护；Esc 关材料弹窗会漏一个 object URL | 在 shell 装配处做一次**委托**：`document` 上点击 `[data-close]` → 关闭其所在最近的 `dialog`；所有静态 X 统一加 `data-close`（保留既有 id 与既有监听不冲突：委托里判 `!dialog.open` 防双关）；`materials-dialog` 加 `close` 监听调 `clearPreview()` | 已完成（本批） |
| F-07 | 工作流 | `public/workflows/*` 与 CSS | 首屏 fit 缩放后节点文字不可读；右侧检查器挤占画布导致节点被裁切；空画布无引导（待逐一验证后处理） | 编辑 7 节点模板需要放大 + 拖动才看清 | 见 §六 Batch 4（画布/检查器） | 部分完成（第 4 批：检查器页签 + 可收起释放画布宽度；节点密度/缩放下限见剩余项） |
| F-08 | 触发器 | `public/triggers-view.js` | 列表状态标签用的是运行结果（已完成/失败/已跳过），不是启用状态；「测试」与「立即触发」无区分说明；「启用」是否立即生效不明确 | 误判触发器状态；误用「测试」发起真实运行 | 见 §六 Batch 4（触发器） | 部分完成（第 4 批：状态语言与测试/运行区分；列表仍以「上次结果」挂在名称旁） |

### P1

| 编号 | 页面 | 位置 | 问题 | 建议 | 状态 |
| --- | --- | --- | --- | --- | --- |
| D-01 | 侧栏 | `index.html:150-311` | 设置/折叠两个图标放在品牌行；模式、Harness、新建、最近+项目四块平铺；「统计」挂在「最近」标题旁（`i-spark`），「新建项目」「管理当前项目」再挤两个图标；项目被当成历史筛选器 | 侧栏分三层：品牌/全局导航 → 上下文（模式/Harness 可折叠、有当前值摘要）→ 当前视图对象（历史/模板/触发器）。项目与统计的入口位置另议，不新增空页面 | 已完成（第 4 批：会话配置可折叠 + 摘要；统计移到品牌行；新建会话紧随配置区） |
| D-02 | 主会话空状态 | `index.html:610-635` | 海报式空状态，与侧栏模式、`#mode-hint` 三重重复 | 改为 2–3 行行动引导 + 唯一一张「第一次用」卡；模式说明只留一处 | 已完成（第 4 批：三行行动引导 + 一行当前模式；旧海报移除） |
| D-03 | 运行工具栏 | `index.html:414-461` | 最多 11 个等重按钮平铺；无分组、无「更多」；停止在最右 | 「状态 + 停止」常驻为主；结果族（质量/材料/产出/黑板）聚合为结果区入口；运行后动作（续跑/分支/存模板/导出）收进运行概况或「更多」 | 已完成（第 4 批：结果族 / 更多菜单（续跑·存模板·分支·导出）/ 停止红色主位 + 帮助） |
| D-04 | 运行视图 | `index.html:558-654` | 概况区里「查看任务/查看已有产物」与 tab、工具栏重复；`role="tablist"` 的 tab 无 `aria-controls`/`tabpanel`；结果分散在 4 个弹窗 + synthesis details | 概况只留状态与主要问题；结果统一入口（内容列表 → 详情 → 元数据 → 操作）；补齐 tab 语义 | 已完成（页签语义/键盘 + 结果组 role="group"「运行结果」；不新建聚合弹窗，理由见 §十三） |
| D-05 | 设置 | `index.html:2459-3005` | 单列 30+ 字段无分类导航；风险项与普通项同级同墙；长说明常驻 | 分类锚点（顶部 chip 或左列）；风险项统一风险样式；说明收进可展开的 inline help；搜索覆盖全部（F-02） | 待排 |
| D-06 | 工作流 | `index.html:659-733`、`styles.css:4339+` | 顶部保存/删除/预演/运行 + 第二行节点类型 chips + 搜索 + 网格数值 + 自动布局 + 缩放三键一行；删除无危险样式；检查器在模板设置与节点之间原位置换 | 一层次一个工具条；删除用 danger 样式且与保存分开；检查器加「节点 / 模板」分段；检查器可收起、画布比例可调；缩放设可读下限或提示 | 部分完成（第 4 批：节点/模板页签、面板可收起、宽度 300→264、删除危险样式；fit 缩放可读下限未动） |
| D-07 | 触发器 | `index.html:815-1037` | 左侧表单（名称/模板/触发方式/间隔/参数/限制/启用/保存/放弃）与右侧状态卡各说各话；顶部四个等重动作 | 左侧只编辑定义（启用做成即时生效开关并给反馈）；右侧「上次/下次/最近运行/历史」统一为状态与运行记录区；「测试」明确标注不产生正式运行并按次要动作放置 | 部分完成（第 4 批：测试改「测试（不启动）」+ 提示、立即触发/停止说明、启用随保存提示、列表状态加「上次 ·」前缀、删除危险样式；右侧状态区结构未动） |
| D-08 | 输入区 | `index.html:1605-1710` | 运行环境摘要折叠；cwd pill 实际打开配置弹窗，名字却是「选择工作目录」；附件 pill 先弹菜单多一次点击；轮数无单位、非法值静默回到 4（`clampInt(...,4)`） | 见 Batch 3：目录弹窗改名 + 原生选择器；附件直接开文件选择，文件夹作为第二项；轮数非法值回到上一个合法值并给 inline 提示 | 已完成（第 3 批：执行选项独立成组；附件主按钮直连文件选择器，箭头开菜单；轮数非法值保留上次合法值并给范围提示） |
| D-09 | 重启/状态保持 | `shell.js:236-286` | `switchingView` 在未保存询问之后才置位；连点两个导航时第二个点击被丢弃；`state.runView` 不持久化（刷新回对话） | 把切换意图排队或在进入 guard 前置位；runView 可写入会话级偏好（纯前端） | 待排 |
| T-01 | 全局 | 见 §五 | 路径概念混用：工作空间/工作目录/允许的工作目录/允许的工作区根/共享工作空间/共享路径/运行目录 | 统一为：运行目录、授权目录、项目目录、项目文件范围、运行工作空间、共享路径；同步改中英文 | 已完成（核心入口；触发/工作流提示语随第 4 批） |
| T-02 | 运行概况/触发器 | `index.html:544, 1939` | `data-i18n="技术详情"` 的初始文本是英文 "Technical details"；`data-i18n="测试触发器"` 初始文本 "Test trigger" | 静态文本与中文键一致（避免脚本未跑/失败时混语） | 已完成（本批） |
| T-03 | 图标 | `index.html:416-445` | 图标语义重复：材料/产出同为 `i-folder`；工作空间/黑板同为 `i-board`；续跑/重新探测同为 `i-refresh`；存为模板/导出同为 `i-copy`；项目齿轮与设置齿轮相同 | 为不同动作配可区分图标，或同类动作合并入口后减少图标种数 | 已完成（第 5 批：新增 7 个图标；统计/项目编辑/材料/工作空间/续跑/存为模板/导出不再与邻居共用图标） |
| A-01 | 全部图标按钮 | `index.html` | 大多数图标按钮有 `aria-label` + `title`，但 `title` 与 `aria-label` 文案不一致（如「关闭黑板」vs「关闭」）；`#win-*` 的 title 是中文且不随语言重译 | 统一「可访问名 = 可见提示」；窗口按钮补 i18n 刷新 | 已完成（收尾：交互控件的 aria-label 与 title 全部一致，扫描用例守住） |
| A-02 | 运行视图 | `index.html:558-596` | `role="tab"` 无 `aria-controls`、面板无 `role="tabpanel"`/`aria-labelledby`；无左右方向键切换 | 补齐 tab 语义与键盘 | 已完成（第 5 批：aria-controls / tabpanel / aria-labelledby，左右方向键 Home End 切换并带焦点） |
| A-03 | 首次向导/onboarding | `index.html:1346` | 步骤条 `aria-hidden="true"`，读屏不知道「第几步/共几步」，靠 `#onboard-progress` 文本补 | 保留 progress 文本即可；补齐步骤项的可访问状态 | 已完成（收尾：两处向导步骤条移除 aria-hidden、加 aria-label 与 aria-current="step"） |

### P2

- `copyText` 1.4 秒后把 `textContent` 写回 `original`（`app.js:501-505`）：期间换语言会写回旧语言；按钮本身没有 `aria-live`，复制成功读屏不播报。
- `#onboard-cwd-note` 文案「之后可以在输入框左侧的目录按钮里随时更换」——实际按钮叫「选择工作目录」但只是打开表单。
- `#stats-btn` 用 `i-spark`（像 AI/魔法）表示统计；`#harness-more` 的 `aria-expanded` 没有 `aria-controls`。
- `harness-list` 每项有两个热区（checkbox 与名字按钮），checkbox 24px 可点区偏小；名字按钮里同时放 monogram、名称、模型名、状态点、标签，行高 44px 时在 1024 宽以下拥挤。
- 设置页长说明与英文 tail 截断（`index.html:2531` 的 `data-i18n` 文本比显示文本长一句半，`localizeDom` 会把「不可撤销」一句重新塞回去——同一元素两套文案）。
- CSS：单文件 6,252 行、`@media (max-width: 560px)` 出现 5 次以上（1580/2949/5290/5670/6135/6162），断点集合 {1120, 900, 760, 720, 560} 不统一；组件尺寸分散（`.btn-sm`/`.btn-compact`/`.mini`/`.pill`/`.icon-btn`/`.win-btn`/`.more-btn`）。不重写，但新增/改动只准用现有 token。
- 统计弹窗（`stats-dialog`）、共享工作空间弹窗等表格化内容在 760 以下需要横向滚动（截图未覆盖）。

## 三、重复入口与按钮映射（首轮）

| 功能 | 现有入口 | 判定 | 处理 |
| --- | --- | --- | --- |
| 工作目录配置 | 输入区 `#cwd-btn`、侧栏设置→工作目录、向导第 1 步 | B 保留主入口 + 快捷入口 | 主入口：设定弹窗；向导与输入区都是同一弹窗的快捷入口。标题与字段统一（T-01 / B03 选择器） |
| 新建会话 | 侧栏 `#new-btn` | 保留 | 唯一主入口；补 disabled 原因（`title`） |
| 关闭弹窗 | 头部 X（22 个有、2 个没有）、底部取消/完成、Esc、遮罩点击（原生 dialog 不含遮罩点击） | A 合并机制、保留多入口 | 统一委托 `data-close`；遮罩点击不做全局开启（易误触），语义化确认弹窗保持必须选择 |
| 运行视图切换 | `run-views` tabs（对话/任务/时间线）、概况 `#ro-tasks` | B 保留 | tabs 是主入口；`#ro-tasks` 是概况内的直跳（保留） |
| 查看产出 | 工具栏 `#artifacts-btn`、概况 `#ro-artifacts`、对话末尾产物卡片（`channels`） | B 保留 | 保留三处，文案统一为「产物」；「查看已有产物」改「查看产物」 |
| 帮助 | 工具栏 `#open-help`、F1、`?` | B 保留 | 不改 |
| 设置 | 品牌行 `#open-settings`、向导「跳过」后的引导、更新提示 | B 保留 | 不改 |
| 关闭右侧「运行工作空间」对话框 | 头部 `#close-workspace` 无 `data-close` | A 合并机制 | 补 `data-close`（保留原 id） |

## 四、弹窗清点（25 个静态 `<dialog>` + 2 个内嵌选择器）

| 弹窗 | 关闭手段（现状） | 结论 |
| --- | --- | --- |
| `settings-dialog` | X(`data-close`)、底部保存、Esc | OK；搜索缺陷 F-02 |
| `harness-dialog` | `data-close`（`harnesses.js` 另行绑） | 统一委托后避免重复绑定（委托里检查是否已 open） |
| `add-dialog` | 同上 | 同上 |
| `workspace-dialog` | `data-close`（`settings.js:943` 绑） | 改标题/字段（T-01），加目录选择（B03） |
| `save-template-dialog` | **无 X**，仅「取消」按钮（`method=dialog` submit） | 补 X（F-04） |
| `trg-wizard` | `#trg-wizard-close` → `wizardView.close()` | 需确认 `close()` 清理草稿（见 `triggers-wizard.js:187`） |
| `scope-picker` | `#scope-picker-close` → `closeScopePicker` | 同上；Esc 关闭后状态是否清理待查 |
| `onboard` | `#onboard-close` → `closeOnboarding` | Esc 关闭是否持久化「不再提示」待查 |
| `wf-example-dialog` | `#wf-example-close` → `closeExamples` | OK |
| `help-dialog` | `#help-close` → `closeHelp` | OK |
| `board-dialog` | `#close-board` / `#board-done` → `closeBoard()`；`close` 事件停轮询 | OK；补 `data-close` 后需确认不会双调（`closeBoard` 幂等） |
| `quality-dialog` | `#close-quality` / `#quality-done` | OK |
| `artifacts-dialog` | `#close-artifacts` | OK |
| `artifact-dialog` | `#close-artifact` | OK |
| `materials-dialog` | `#close-materials` / `#materials-done`（清预览）；**Esc 不清预览** | 加 `close` 监听清预览（F-06） |
| `wf-preview-dialog` | `#close-wf-preview` + 预演取消 | OK |
| `trg-test-dialog` | `#close-trg-test` + 测试关闭按钮 | OK |
| `project-dialog` | `#close-project`；内嵌 `share-picker`（非 dialog，`#share-picker-close`） | 内嵌选择器 OK；项目弹窗字段术语见 §五 |
| `shared-workspace-dialog` | `#close-workspace`（名字与 `workspace-dialog` 字段几乎撞车） | 补 `data-close`；标题改「运行工作空间」 |
| `export-dialog` | `#close-export` | OK |
| `stats-dialog` | `#close-stats` | OK |
| `resume-dialog` | `#close-resume` + 取消 | OK |
| `branch-dialog` | `#close-branch` + 取消 | OK |
| `unsaved-dialog` | 三选一按钮 + Esc(`cancel` → cancel) | 语义正确，不放 X/遮罩关闭 |
| `confirm-dialog` | 确认/取消 + Esc | 语义正确，不放 X/遮罩关闭 |

**通用缺口**：`showSheet()` 不判重（F-05）；没有全局「弹窗栈/焦点恢复/Esc 策略」的说明文档；`<form method="dialog">` 的表单里按 Enter 会触发 DOM 顺序第一个 submit（多为「取消」或 X），与「保存」预期相反——需逐个核对（`settings-form` 的 X 是 `type="button"` 不进 submit，OK）。

## 五、概念与术语（T-01）

| 后端字段/来源 | 现在界面上的叫法（zh） | 应该统一为 | 出现处 |
| --- | --- | --- | --- |
| 本次运行的 `cwd`（`state.cwd`） | 「本次工作目录」「工作目录」「运行目录」 | **运行目录** | `#ws-cwd`、输入区 pill、向导第 1 步、设置说明 |
| `settings.workspaceRoots`（允许根，安全边界） | 「允许的工作目录，每行一个」「允许目录」「允许的工作区根」 | **授权目录** | `#ws-roots`、`#mcp-client-workspace-roots`、向导文案、设置 |
| 项目的 `cwd` | 「工作目录」 | **项目目录** | `#project-cwd` |
| 项目的 `allowedRoots` | 「文件范围」「只使用工作目录」 | **项目文件范围** | `#project-roots` |
| 运行产生的共享文件/知识/成果（`ws-*`） | 「工作空间」「共享工作空间」 | **运行工作空间** | 工具栏 `#workspace-btn`、`shared-workspace-dialog` |
| 项目对另一项目的只读授权路径 | 「共享路径」 | **共享路径**（不变） | `#share-paths`、`share-picker` |

配套英文：运行目录 `Run directory`；授权目录 `Allowed directories`；项目目录 `Project directory`；项目文件范围 `Project file scope`；运行工作空间 `Run workspace`；共享路径 `Shared paths`。

同步规则：**「选择目录 ≠ 授权」**。目录选择器只填值；授权目录的增删必须经原有 `/api/settings` 校验（或原字段提交），前端不扩大范围、不自动把新选目录加入授权。

## 六、修改边界（必须持续满足）

### 允许修改

| 路径 | 理由 |
| --- | --- |
| `public/index.html` | 结构、弹窗 X、字段标签、静态文案、目录按钮 |
| `public/styles.css` | 窄屏不藏标签、按钮/布局修正 |
| `public/app/**` | 窗口初始化、弹窗委托、设置搜索、目录选择接线、文案 |
| `public/workflows/**`、`public/triggers*` | 纯 UI（后续批次） |
| `public/i18n.js`、`public/theme.js` | 文案与主题 |
| `e2e/**` | 前端测试与视觉矩阵 |
| `desktop/preload.cjs`（最小） | 暴露 `pickDirectory()` |
| `desktop/main.js`（仅 `icolink:pick-directory` 一个 IPC） | `dialog.showOpenDialog({ properties: ['openDirectory'] })`，只回传路径或 `null`，不读写文件 |
| `docs/architecture/**` | 本文档与验收记录 |

### 明确禁止（本轮一个字节都不动）

`src/**`、`bin/**`、`scripts/**`、`desktop/main.js` 中除新增目录选择 IPC 外的任何行、`package.json` 版本号与依赖、`CHANGELOG.md` 的发布段、`.github/**`、数据库/持久化格式、权限与安全策略语义、任何 API 的请求语义或返回结构。

### 禁止事项的自查

- 不为测试通过削弱断言；不造演示按钮；不用假数据；不引框架；不无差别重写 CSS；不升版本、不 Release、不提交、不推送。
- 每批开工/收尾都查 `git status` 与 `git diff --stat`；触及 `src/` 立即回退。

## 七、分批执行计划

| 批次 | 内容 | 验收 |
| --- | --- | --- |
| 1（本轮） | F-01 窗口双初始化；F-02 设置全量搜索；F-03 窄屏标签；F-04 保存模板 X；F-05 `showSheet` 判重；F-06 弹窗 `data-close` 委托 + 材料预览清理；T-01 核心入口术语；T-02 静态混语；B03 原生目录选择（主进程 IPC + preload + 目录弹窗/向导/项目弹窗按钮） | `npm test`、`npm run lint`、`npm run test:e2e`、`npm run visual:check` 通过；新增弹窗/搜索/目录测试 |
| 2 | 弹窗验收表补全：逐个 dialog X/Esc/焦点恢复/资源清理测试；`confirm`/`unsaved` 不强制 X；`form method=dialog` Enter 行为测试 | `npm run test:e2e` 新用例全绿 |
| 3 | 输入区重排（C03）：常用 / 执行选项 / 高级选项三层，窄屏换行不藏标签；附件直接开选择器；轮数非法值保留上次合法值并提示 | 视觉矩阵 560/390 |
| 4 | 信息架构（C01/C02）：侧栏分层与会话配置折叠；空状态去海报；运行工具栏分组；触发器状态语言；工作流检查器分页与画布比例 | 视觉对比、e2e |
| 5 | 组件状态统一（C04/E01）：Idle/Loading/Success/Error、危险样式、a11y 扫描（F02）与视觉矩阵补全（F03） | `visual:check`、新增扫描用例 |
| 6 | 回归、范围审计、前后截图对比、交付报告 | 全套命令 + `git diff --stat` |

## 八、本轮未做但已记录的剩余项

- `stats-dialog`、`shared-workspace-dialog` 在 760 以下的表格横向滚动体验未验证。
- `deps:check` 包含 `public`，本轮新增依赖不得成环。
- 全量图标去重（T-03）与 CSS 断点收敛属于第 5 批，不在本轮顺手做。


## 九、第一批（2026-12-15）实际改动与验证

改的文件（全部在允许范围内，未提交、未推送、未升版本）：

- 前端：`public/index.html`、`public/styles.css`、`public/app.js`、`public/app/shell.js`、`public/app/ui.js`、`public/app/controllers/{settings,composer,materials,projects,onboarding}.js`、`public/i18n.js`、`public/trigger-test-view.js`、`public/workflows/{inspector,runtime}.js`
- 桌面桥：`desktop/main.js`（仅新增 `icolink:pick-directory`）、`desktop/preload.cjs`（仅新增 `pickDirectory`）
- 测试：`e2e/ui.e2e.mjs`（更新 1 处术语断言 + 新增第 8 个用例：桌面桥只装一次 / 目录选择只填值 / 设置搜索覆盖全部设置组）
- 未改 `src/**`、`bin/**`、`scripts/**`、`package.json`；没有新增需要改服务端静态白名单的文件（目录选择助手并入已在白名单里的 `public/app/ui.js`）。

关键实现细节：

- 窗口控制：`applyDesktopChrome` 只由 `createShell().start()` 调一次，并加 `desktopChromeBound` 幂等守卫；`toggleMaximize` 不再连发两次。
- 弹窗：`showSheet()` 判 `dialog.open`；`document` 上委托 `[data-close]`（点击所在 dialog 关闭，已关则不动）；22 个静态 X 补齐 `data-close`；`save-template-dialog` 补 X；`materials-dialog` 的 `close` 事件清预览。`confirm-dialog` / `unsaved-dialog` 仍不放 X / 遮罩关闭。
- 设置搜索：`applySettingsFilter` 遍历 `#settings-form .field-group` 全部 7 组；无查询按高级开关恢复，有查询按命中显隐并计数，Enter 滚动到第一个命中。
- 目录选择：`desktop/main.js` 的 `ipcMain.handle('icolink:pick-directory')` 只弹 `dialog.showOpenDialog({ properties: ['openDirectory','createDirectory'] })`，取消返回 `null`；界面只在 `window.icolinkDesktop.pickDirectory` 存在时显示「选择目录… / 添加目录…」，填值后只做「在不在授权目录内」的字符串关系提示，保存仍走原 `/api/settings` 与 `/api/projects` 校验；不会自动把选中目录加入授权（向导第 1 步沿用原有「完成时加入授权目录」的既有规则，但提示文案已明说）。
- 窄屏：删掉 ≤560px 隐藏「结束后汇总 / 汇总者」标签的两条规则，改由 `.composer-left` 换行；截图 560 / 390 已确认标签可见。
- 术语：运行目录（cwd）、授权目录（workspaceRoots）、项目目录、项目文件范围、运行工作空间、共享路径；中英文映射同步（i18n 测试 3/3）。

验证读数（2026-12-15，本地）：

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,594 项：1,571 通过 / 0 失败 / 23 跳过 |
| `npm run test:e2e` | 8/8 通过（新增桌面桥与目录选择用例） |
| `npm run visual:check` | 通过（无溢出、越界或遮罩；560/390 截图已更新） |
| `npm run lint` | 0 error / 90 warning（基线 92，无新增） |
| `npm run deps:check` | 0 环（249 模块 / 836 依赖） |
| `npm run format:check` | 通过 |
| Electron 真机 | 未在本轮执行（新增 IPC 仅 10 行，渲染侧已用 preload 桩在浏览器 E2E 覆盖；真机需 `npm start` 手测「最大化 / 还原」「选择目录」） |


## 十、第 2–3 批（2026-12-15 续）实际改动与验证

### 第 2 批：弹窗验收

- **修复**：`save-template-dialog` 的表单底部「取消」原来是 `type="submit" value="cancel"` 且排在「保存」前面，在名称框按回车会走取消并丢掉输入。现在「取消」改为 `type="button" data-close`，回车命中「保存」（`returnValue='ok'`）。
- **测试**（`e2e/ui.e2e.mjs` 第 9 个用例）：
  - 静态清点：除 `confirm-dialog` / `unsaved-dialog` 外，25 个静态 dialog 全部有 `[data-close]` 入口；确认类两个反而不得有（不能给用户绕开二选一的静默关闭路径）；
  - 帮助弹窗：按钮打开 → X 关闭 → 焦点回到 `#open-help`；F1 打开 → Esc 关闭 → 焦点恢复；
  - 运行目录与授权目录弹窗：Esc 关闭 → 焦点回到 `#cwd-btn`；
  - 存为模板弹窗：输入名称后回车 → `returnValue === 'ok'`；
  - 同一弹窗连点入口两次不抛 `InvalidStateError`，X 关一次即干净。

### 第 3 批：输入区重排（C03 / D-08）

- `public/index.html`：`#composer-box` 内分成三层——指令输入框；`#composer-options`（`role="group"`，可见的分组标题「执行选项」+ 结束后汇总 / 汇总者 / 轮数 / 本次完全访问）；`.composer-bar`（运行目录 pill、附件主按钮 + 箭头菜单、发送按钮）。高风险「本次完全访问」仍在选项组里平铺可见，保留 `check-warn` 警示样式，不折进任何折叠区。运行环境摘要 `#env-summary` 仍是可折叠的详情层（有风险时自动展开，既有逻辑未改）。
- **附件直连**：`#attach-btn` 点击直接打开文件选择器；新增 `#attach-toggle`（`aria-haspopup="menu"`、`aria-expanded`、`aria-controls="attach-menu"`）打开「选择文件 / 选择文件夹」菜单。`composer.js` 的 `setAttachMenu` / Esc / 点击外部关闭同步改到箭头按钮上。
- **轮数**：`shell.js` 的 `change` 处理器不再把非法值静默回落到 4；非法输入（空、小数、越界）保留上一次合法值，并给输入框设 `aria-invalid`、把旁边的范围提示「1–12 的整数」标红 1.6 秒。
- **整组空行**：`refreshComposer` 在结束汇总 / 汇总者 / 轮数 / 完全访问四项都被藏掉时连 `#composer-options` 一起隐藏。
- **样式**：`styles.css` 末尾新增 .composer-options / .options-label / .rounds-hint / .attach-toggle 规则；≤560px 的选项组内边距与行距单独调整（不改标签可见性）。
- **i18n**：新增 4 个键（执行选项、1–12 的整数、更多附件方式、添加文件），中英同步。
- **测试**（第 10 个用例）：执行选项与发送行分离且标签可见；附件主按钮直连选择器（点一次只触发 `attach-input.click` 一次且不展开菜单）、箭头切换菜单并维护 `aria-expanded`；切到圆桌模式后轮数合法值 7 保留、越界值 99 退回 7 并短时标红。

### 本批次验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,594 项：1,571 通过 / 0 失败 / 23 跳过 |
| `npm run test:e2e` | 10/10 通过 |
| `npm run visual:check` | 通过（1440 / 560 / 390 截图已更新：执行选项一行、上下文与发送一行） |
| `npm run lint` | 0 error / 90 warning（无新增） |
| `npm run deps:check` | 0 环（249 模块 / 836 依赖） |
| `npm run format:check` | 通过 |

### 仍然待排

- 第 4 批（IA）：侧栏分层与会话配置折叠、空状态去海报、运行工具栏分组、触发器状态语义与测试/运行区分、工作流检查器分页与画布比例。
- 第 5 批：组件状态统一（Idle/Loading/Success/Error）、危险样式、图标去重、a11y 扫描、视觉矩阵扩展。
- Electron 真机手测（最大化 / 还原、原生目录选择框）仍未执行。


## 十一、第 4 批：信息架构（2026-12-15 续）

### 改动

- **侧栏（C01 / D-01）**：`#side-sessions` 里的「协作模式 + Harness」收进 `<details id="session-setup">`，摘要行显示「会话配置」+ `#setup-brief`（`{模式} · 已选 {n}`，由 `composerController.refresh` 更新）；展开状态写入 `icolink.session.setup`（默认展开）。`#stats-btn` 从「最近」标题移到品牌行（统计是全局用量，不是历史列表的附属）。「最近」标题只留 `#project-new`。
- **空状态（C02 / D-02）**：去掉插画/巨型模式名海报，换成「写一条指令，开始这次协作」+ 三行编号引导 + 一行「当前协作模式 · 广播 · 说明」。保留 `#empty-mode-name` / `#empty-mode-desc` / `#onboard-card`，`renderEmpty()` 与首次使用卡片逻辑未改。
- **运行工具栏（D-03）**：`.toolbar-actions` 拆为结果组 `#run-result-actions`（质量 / 材料 / 产出 / 运行工作空间 / 黑板）、`#run-more` 菜单（续跑 / 存为模板 / 分支 / 导出，`role="menu"` + `menuitem`）、`#stop-btn`（`.btn-stop` 警示色，挪到帮助左侧）、`#open-help`。菜单逻辑放在 `ui.js#bindRunMoreMenu`（打开、点外部收起、Esc 还焦点、window blur）；`run-view.js#syncRunMore` 在四项全隐时收起入口；`resetStage` 一并收起。
- **触发器（D-07 / F-08）**：`#trg-test` 文案改「测试（不启动）」并加 title；`#trg-fire` / `#trg-cancel` 加 title 说明；`#trg-delete`、`#wf-delete` 用 `.btn-danger-quiet`；启用勾选旁加「启用状态随『保存』生效。」；侧栏列表状态文案加前缀「上次 · 完成 / 失败 / 已跳过」。
- **工作流检查器（D-06 / F-07）**：`renderInspector` 顶部加「节点 / 模板」`role="tablist"` 页签（无选中节点时节点页签禁用并提示），节点内容放入 `.wf-inspector-body`，分组折叠只在 body 内进行；面板宽度 300 → 264px 且可收起（`#wf-inspector-toggle`，`aria-controls` / `aria-expanded`，收起后自动 `fitView` 一次，画布宽度增加 264px）。
- **i18n**：新增 19 个键（会话配置、空状态引导三句、更多、触发器提示、测试（不启动）、配置面板页签等），中英同步。
- 无新增文件（静态白名单约束）；`public/app/shell.js` 的菜单逻辑迁到 `public/app/ui.js` 以保持行数在 ESLint 阈值内（0 新增 warning）。

### 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,594 项：1,571 通过 / 0 失败 / 23 跳过 |
| `npm run test:e2e` | **11/11 通过**（新增第 11 条：侧栏摘要与折叠持久化、统计挪位、空状态结构、工具栏分组与菜单键盘、检查器页签与收起后画布变宽） |
| `npm run visual:check` | 通过（1440/560/390、浅/深/英截图已更新） |
| `npm run lint` | 0 error / 90 warning（无新增） |
| `npm run deps:check` / `format:check` | 0 环（249 模块 / 837 依赖）/ 通过 |

### 第 4 批后仍待办（第 5 批）

- 组件状态统一（Idle / Loading / Success / Error）与危险操作统一样式（已起 `.btn-danger-quiet`、`.btn-stop`，其余按钮尚未全接）。
- 图标去重（T-03）、`aria-label` 与 `title` 一致性（A-01 剩余）、运行视图 tab 的 `aria-controls`/`tabpanel`（A-02）、向导步骤条（A-03）。
- 视觉矩阵补「运行中 / 已完成 / 失败 / 项目弹窗」等状态截图（F-03）；按钮自动扫描（F-02）补充为测试。
- Electron 真机手测（最大化/还原、原生目录选择框）仍未执行。


## 十二、第 5 批：组件细节、无障碍与测试矩阵（2026-12-15 收尾）

### 改动

- **图标去重（T-03）**：SVG 图标表新增 `i-chart / i-edit / i-layers / i-file / i-redo / i-save / i-download`；`#stats-btn` 用柱状图（不再用星火）、`#project-edit` 用铅笔（不再与设置共用齿轮）、`#materials-btn` 用文件、`#workspace-btn` 用层叠、`#resume-btn` 用重做箭头、`#save-template-btn` 用保存、`#export-btn` 用下载。
- **运行视图页签无障碍（A-02 / D-04）**：三个 tab 补 `id`、`aria-controls`、`tabIndex`（激活 0 其余 -1）；`#channels` / `#run-tasks` / `#run-timeline` 标为 `role="tabpanel"` 并用 `aria-labelledby` 指向各自 tab；`setRunView` 同步 `tabIndex`；`#run-views` 上监听 ArrowLeft / ArrowRight / Home / End 切换并带焦点。
- **无障碍扫描发现并修掉的真实缺口**（第 12 条用例驱动）：
  - `#trg-paths`、`#trg-secret`、`#trg-wiz-paths`、`#trg-wiz-secret` 四个文本控件只有旁边的 `<span>` 标题，没有可访问名 → 标题加 `id`，控件加 `aria-labelledby`；
  - `#hd-model-manual` 手动模型输入框无标签 → 加 `aria-label="手动填写模型名"` 并补英文映射；
  - `#harness-more` 补 `aria-controls="harness-list"`。
- **操作状态（C04 / E01 起步）**：`#send-btn` 随 `state.busy` 设 `aria-busy`；新增 `.btn[aria-busy='true'] { cursor: progress; }` 作为全站 busy 态的基础约定。已有的禁用态 + toast 反馈逻辑未改。
- **测试与视觉矩阵（F-01/F-02/F-03）**：
  - `e2e/ui.e2e.mjs` 第 12 条：扫描会话页、设置（含高级）、Harness 详情、项目弹窗、工作流节点检查器、触发器六个界面——每个可见按钮必须有可访问名（文本 / aria-label / aria-labelledby）；每个 input/select/textarea 必须有关联标签且标签非空；全页不得有重复 id；tabindex 必须合法；并校验图标去重结果。
  - 测试 4 增加页签键盘断言（抽成模块级 helper，避免测试函数超 200 行告警）；第 11 条修掉启动时序竞态（先等摘要文本出现再断言）。
  - `e2e/visual.mjs` 增加「运行目录与授权目录」弹窗与「项目」弹窗的浅/深两套截图（抽成 `captureFormDialogs` helper，main 回到 200 行内）。
  - 新增英文键 `手动填写模型名`；i18n 测试 3/3。

### 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,594 项：1,571 通过 / 0 失败 / 23 跳过 |
| `npm run test:e2e` | **12/12 通过** |
| `npm run visual:check` | 通过（新增 `{light,dark}-workspace-dialog`、`{light,dark}-project-dialog`） |
| `npm run lint` | 0 error / 90 warning（= 基线 90，无新增；测试函数超行通过抽 helper 消除） |
| `npm run deps:check` / `format:check` | 0 环（249 模块 / 837 依赖）/ 通过 |

### 第 5 批后剩余（不掩盖）

- **Electron 真机手测未执行**：窗口「最大化 / 还原」只验证了渲染侧只发一次 IPC（preload 桩），原生目录选择框的真实弹窗/取消行为也只在浏览器用桩覆盖；需 `npm start` 手测一遍。
- 运行结果仍分散在四个弹窗（产物 / 材料 / 质量 / 黑板）与汇总详情里，未做统一「结果」入口（D-04 剩余）。
- 其余可访问名 `title` 与 `aria-label` 文案未逐一统一（A-01 剩余）；向导步骤条未改成可访问结构（A-03）。
- 视觉矩阵的「运行中 / 已完成 / 失败」状态截图仍由 `e2e/visual-run.mjs`（真实运行，需要 harness CLI）覆盖，本次 `visual:check` 不包含这些状态。
- 未提交、未推送、未升版本（按任务书要求）。


## 十三、收尾（2026-12-15 晚）：真机验收与剩余项

### 1. 真实 Electron 桌面壳验收（F04 / B01 / B03）

新增 `e2e/desktop.e2e.mjs`（`node --test e2e/desktop.e2e.mjs`），用 `playwright-core` 的 `_electron` 启动真实 Electron 45 进程，加载真实 `desktop/main.js`、preload、本地服务与窗口：

- 点一次 `#win-max` → `BrowserWindow.isMaximized()` 变 true、`body.is-maximized` 与 `aria-label` 变「还原」；再点一次 → 还原。旧的双重绑定会让两次 `toggleMaximize` 互相抵消，这条在真机上直接证伪。
- 点一次 `#win-min` → `isMinimized()` 为 true，恢复后继续。
- 原生目录选择：替换主进程 `dialog.showOpenDialog` 为返回固定结果的桩（只替换返回值，其余走真实 preload → `ipcMain.handle('icolink:pick-directory')` → 渲染器）。验证：选中填入 `#ws-cwd`；取消不改表单；「添加目录」只追加进 `#ws-roots`；每次点击只调一次主进程，`properties` 恒为 `['openDirectory','createDirectory']`（无 `openFile`）。
- 点 `#win-close` → 进程触发 close 事件退出。

**受限会话下的测试启动垫片（不改应用代码）**：本机环境设了 `ELECTRON_RUN_AS_NODE=1` 且 Chromium 沙箱/单实例锁/用户目录写入被拒，因此测试用：
`--no-sandbox`、`--user-data-dir` 与 `ICOLINK_HOME` 指向工作区 `.tmp-test`（gitignore）、入口用 `e2e/electron-harness.mjs`（只在加载真实 `desktop/main.js` 前把 `app.requestSingleInstanceLock` 改成恒真并设 userData 路径）。**应用源码一行未为测试让步**；`desktop/main.js` 仍只多了 `icolink:pick-directory` 一个处理器。
说明：系统原生弹窗的「长得怎么样、用鼠标点选」未由机器点过；IPC 契约、参数、返回/取消与界面接线已由真机进程覆盖。

### 2. 剩余项处理

- **A-01 文案统一**：`index.html` 中 10 个交互控件的 `aria-label` / `title` 不一致全部对齐（关闭类按钮统一为具体名称如「关闭黑板」；`#open-help` 用「帮助（F1 或 ?）」；`#wf-search` 用带 Enter 说明的名称；`#refresh-harness` 用「重新探测 Harness」）；扫描用例新增「交互控件 aria-label = title」断言。
- **A-03 向导步骤条**：`#onboard-steps`、`#trg-wizard-steps` 移除 `aria-hidden`，加 `aria-label`；`renderOnboardStep` 与触发器向导在切换步骤时同步 `aria-current="step"`（触发器向导把标记抽成模块函数避免函数超行）。首次向导断言并入 `assertOnboardStep` helper。
- **D-04 结果入口**：`#run-result-actions` 加 `role="group"` / 「运行结果」语义，页签与面板语义/键盘已在第 5 批补齐；概况里的「查看任务 / 查看已有产物」按 §三 的判定保留为概况内直跳（B 类：主入口 + 快捷入口）。**没有新建「结果总览」聚合弹窗**：四类结果（产物 / 材料 / 质量 / 黑板）各有独立数据契约与既有对话框，聚合需要新读接口或复制四套渲染，且会改变各类数据的呈现语义（D-05 明确不允许）；保持分组入口是当前范围内的最优解。
- **F-03 状态截图**：`visual.mjs` 的假 core 加入一条「已完成但部分失败、含待人工节点」的运行记录（`visualRun`），新增 `{light,dark}-run-failed` 与 `{light,dark}-run-failed-760` 截图；加上此前新增的 `{light,dark}-{workspace-dialog,project-dialog}`。真实模型输出下的活跃/运行中态仍由需要 harness CLI 的 `visual-run.mjs` 覆盖。

### 3. 收尾验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,594 项：1,571 通过 / 0 失败 / 23 跳过 |
| `npm run test:e2e` | **12/12 通过** |
| `node --test e2e/desktop.e2e.mjs` | **1/1 通过**（真实 Electron） |
| `npm run visual:check` | 通过 |
| `npm run lint` | 0 error / 90 warning（= 基线） |
| `npm run deps:check` / `format:check` | 0 环 / 通过 |

### 4. 仍未做的（如实）

- 系统原生目录选择框的窗口外观与鼠标交互没有自动点过（用主进程桩验证 IPC 行为）。
- 未做统一的「结果总览」聚合弹窗（理由如上）。
- 未用真实 harness CLI 跑 `visual-run.mjs`（运行中/完成的真实输出态截图）。
- 未提交、未推送、未升版本（按任务书要求）。
