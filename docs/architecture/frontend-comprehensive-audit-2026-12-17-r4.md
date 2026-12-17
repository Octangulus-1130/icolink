# 前端综合审计报告（第四轮）

- 日期：2026-12-17
- 基线：`bbc55b6`（此前已修掉「弹窗叉号被窗口拖拽区吞掉」与「侧栏 Harness 列表溢出压住新建会话/最近」两项）
- 范围：`public/**`（HTML / CSS / 全部前端脚本）、`e2e/ui.e2e.mjs`。本轮改动均为纯前端与文档，不改服务端、存储格式与接口。
- 方法：
  1. 真实浏览器逐状态审计：浏览器视口 1440×900 / 1024×768 / 900×700 / 760×700 / 560×700 / 390×844 / 360×800 / 320×640；桌面无边框外壳（`icolinkDesktop` 桥）1440×900 / 1280×800 / 1024×768 / 960×620（最小窗口）。覆盖会话空态、运行详情（对话/任务/时间线）、工作流（默认/选中节点）、触发器（自动选中/表单）、使用指南（第 1 步与内嵌快速开始）、设置、工作目录/项目/Harness/统计弹窗、侧栏展开与折叠；中英文各跑一遍。
  2. 对每个状态做命中测试：可见可交互控件的中心点必须命中自身（或其后代/所属 label），不能被其它元素挡住；同时检查与 `#win-controls` 相交、根横向溢出、弹窗越界、关键页头/工具条/输入区成对重叠。折叠 `<details>` 内的隐藏字段不参与判定。
  3. 条目级真实操作：设置目录逐项跳转（560 / 390 / 360 / 320）、任务/时间线切换与新建会话后的舞台滚动复位、窄屏触发器/工作流页头侧栏入口、真实 `toast()` 在模态弹窗内与「顶栏被进度/预算撑高」时的位置与可点击性。
  4. 结构检查：重复 `id`（608 个，0 重复）、`aria-labelledby/controls/for` 失效引用（0）、缺 `type` 的静态按钮（0）、表单提交接管、弹窗关闭/取消入口。
  5. 门禁：前端相关单测、`npm run test:e2e`、`e2e/desktop.e2e.mjs`、`npm run visual:check`、ESLint、Prettier。

## 1. 总体结论

- 没有发现 P0 级安全、注入或数据破坏问题；`public/**` 仍无 `innerHTML` / `outerHTML` / `eval`。
- 本轮新发现并修复 **8 项**，其中 5 项 P1（会让按钮点不到、事件列表盖住输入区、报错看不见、窄屏困在页面里），3 项 P2。用户截图里的「小灰色圆」是问号按钮外多写的一层 26px 圆形边框，不是图标本身；已去掉。
- 上一轮已修复项保持：弹窗拖拽区 `no-drag`、`session-setup` 的 `::details-content` 伸缩、设置 7 类与高风险分区、工作流 Fit 下限、触发器状态三块。
- 英文界面在 1024 / 960 / 560 / 390 / 320 宽度下复查无新增遮挡；长英文按钮标签在 960×620 下工作流工具条正常换行。

## 2. 本轮发现与修复

| 编号 | 级别 | 问题 | 根因 | 修复 |
| --- | --- | --- | --- | --- |
| R4-01 | P2 | 使用指南入口多出一圈灰色圆（用户截图） | `.help-round` 额外加了 `26px` 圆形边框与底色，而 `#i-help` 图标本身就是带圆圈的问号，视觉上成了双层圆 | 去掉 `.icon-btn.help-round` 的边框/圆角/尺寸覆盖，按钮回归标准图标按钮；同步指南文案「? 图标」与 README |
| R4-02 | P1 | 工作流工具条在 1024 / 960px 窗口横向溢出，缩放、适配、检查器开关被右侧检查器面板盖住（中心点命中 `wf-inspector` 的 `h3` 等） | `.wf-view-actions` 仅在 `≤900px` 媒体查询里才 `flex-wrap`，但桌面最小窗口 960px 主区只剩约 448px；且 `.wf-search`/`.wf-grid` 不收缩 | `.wf-view-actions` 全宽度允许换行、`min-width:0`、`max-width:100%`；`.wf-grid` 不拆字；960×620 实测工具条 `scrollWidth === clientWidth`（448/448） |
| R4-03 | P1 | 运行详情在 1024×768、560×700、360×800、320×640 与 960×620 桌面下，概况卡+页签超出舞台高度后向下溢出：时间线事件盖住输入区（实测提示条/输入框被 `li` 遮住），320×640 甚至看不到页签 | `.stage` 是 `overflow: visible` 的 flex 列；概况卡、页签、任务/时间线列表都在压缩剩余空间，最小高度之和超过舞台时直接画到 `.composer` 上；且切换运行/页签/新建会话不复位滚动 | `.stage` 改为自身纵向滚动并裁剪横向溢出；`.channels` 不再收缩到 0（`flex:1 0 auto`）；任务/时间线恢复自然高度（`flex:none; overflow:visible`）随舞台一起滚动；`resetStage` 与 `setRunView` 在换运行/换页签时 `scrollTop=0` |
| R4-04 | P1 | 设置目录跳转后标题被吸顶导航压住、滚动高亮错类：窄屏目录折成 79px / 113px 两到三行，但 `scroll-margin-top` 仍写死 52px、滚动监听阈值写死 64px | 目录高度随宽度/语言/筛选变化，CSS 与 JS 都用了常量 | `settings-nav.js` 实测导航高度写入 `.sheet-body` 的 `--settings-nav-h`（ResizeObserver + resize + 弹窗 close 同步）；CSS 用 `scroll-padding-top: calc(var(--settings-nav-h,0px) + 14px)`（同时服务点击跳转与键盘聚焦，且不与 scroll-margin 重复计算）；滚动监听阈值改为 `navHeight + 16`；打开设置改为先 `showModal` 再筛选/复位，测量有真实高度 |
| R4-05 | P1 | 提示条两处遮挡：① 弹窗内报错（材料读取失败、Harness 保存密钥失败）的 toast 留在 `body`，被模态 top layer 与遮罩压在下面，整条看不见；② 无弹窗时写死 `top: 52px`，运行中工具栏涨到 114px 时压住「停止 / 更多」，且初始动画还探到 48px | 模态位于 top layer，`z-index:40` 抬不过去；工具栏高度随标题/进度/预算/换行动态变化 | `app.js#placeToastHost`：有 `dialog[open]` 时把 `.toasts` 插进 `.sheet-inner` 的 `.sheet-foot` 上方（成为弹窗布局的一部分，不盖按钮、不被遮罩挡），无弹窗时按 `.toolbar` 实际 `bottom + 10px` 与窗口右边缘写入 `--toasts-top/--toasts-right`；`.toasts:empty` 不占高度；样式补 `.toasts.is-in-dialog` |
| R4-06 | P1 | 窄屏导航陷阱：`≤900px` 时侧栏自动收起、工作流/触发器视图又隐藏公共工具栏（`#show-sidebar` 在里面），导致在触发器页无法回会话、无法打开指南/设置/统计；工作流页也只能靠返回箭头绕一圈 | 窄屏入口只放在 `.toolbar`，而这两个视图把 toolbar 整条 `display:none` | 工作流与触发器页头各加一个 `.nav-drawer-btn`（`#wf-sidebar` / `#trg-sidebar`），仅 `≤900px` 显示、绑到 `toggleSidebar(false)`；宽屏（含桌面最小 960）隐藏；覆盖 `.sheet-head .icon-btn { margin-left:auto }` 的样式冲突 |
| R4-07 | P2 | 指南边界：长按 F1 会 keydown 重复触发反复开关；内嵌快速开始 PATCH 在途时仍可翻步，失败提示写到已隐藏的步骤；`#tour-note`/`#tour-cwd-note` 动态错误无读屏播报 | 缺少 `event.repeat` 判定与提交锁；动态提示位没有 `aria-live` | 键盘监听忽略 `event.repeat`；`quickState.applying` 在途锁：锁住上一步/下一步/完成并阻止重入，`finally` 释放；两个动态提示位加 `aria-live="polite"`；指南头注更新为 11 步 |
| R4-08 | P2 | 触发器表单的吸底保存条会压住滚动中的字段中心；键盘 Tab 或 `scrollIntoView` 到被压在下面的字段时可能仍停在保存条后 | 滚动容器没有底部留白，sticky 保存条高度约 34–73px | `.trg-form` 加 `scroll-padding-bottom: 96px`，窄屏滚动容器 `.trg-pane` 加 64px，聚焦时浏览器把字段滚到保存条上方 |

### 2.1 未计为缺陷的观察

- 触发器保存条本身是 `position: sticky; bottom: -16px` 的设计，滚动过程中内容从其下方经过属预期；修正见 R4-08。审计脚本在初始滚动位置仍会提示「保存条正下方的字段中心被压住」，这是 sticky 行为而非固定按钮被吞。
- 设置弹窗常规分类末尾字段在滚动边界只露出上半像素时也会被命中测试记为「被页脚盖住」，属滚动边界取整，弹窗越界/滚动锁检查正常。
- 所有 24 个静态 `<dialog>` 都有可访问名；`unsaved-dialog` 与 `confirm-dialog` 无 `data-close` 是有意二选一，其余弹窗关闭入口齐全；全部静态按钮带 `type`；每个 `<form>` 的 submit 都被接管（设置、Harness、新增、工作目录、存模板、触发器）。
- 英文界面全视图重跑后只剩上述 sticky 保存条同类的提示；工具栏、页头、指南第 3 步与各弹窗无新增重叠。

## 3. 验证读数

| 检查 | 结果 |
| --- | --- |
| 真实浏览器布局审计（12 个尺寸 × 中英文，共 20 组） | 修复后：无工作流工具条越界、无运行舞台压输入区、无设置标题被吸顶目录压住；只剩 sticky 保存条边界观察（见 §2.1） |
| 前端相关单测 `test/i18n.test.js` + `test/ui-static.test.js` + `test/error-i18n.test.js` | **24/24 通过** |
| `e2e/desktop.e2e.mjs` | 1/1 通过 |
| `npm run test:e2e` | **63/63 通过**（新增两条 r4 布局回归 + 在 Harness 失败用例补弹窗内 toast 可见性断言） |
| `npm run visual:check` | 通过（没有溢出、越界或遮罩问题） |
| ESLint | 0 error；`public/**` 0 条，仓库告警与基线持平（忽略本地被 git 忽略的 `.tmp-test` 调试残留） |
| `npm run format:check` | 通过 |

> 说明：本轮工作期间工作树里出现了另一组未提交的服务端思考流改动（`src/parsers.js`、`src/runner.js`、`src/registry.js`、`src/orchestrator*`、`src/store*`），导致全量 `npm test` 的 17 条失败集中在 `runner` / `parser`（`redactor is not defined`、`PublicStep.thinkingLength` 等），与 `public/**` 无关；本轮不触碰也不提交这些文件。前端范围的门禁读数以上表为准。

## 4. 人工验收边界（沿用）

屏幕阅读器实际朗读顺序、真实 200% 显示缩放、原生目录选择器（Windows 桌面壳）与真实 Harness 全流程仍待人工验收；自动化命中测试与截图不能替代这四项。
