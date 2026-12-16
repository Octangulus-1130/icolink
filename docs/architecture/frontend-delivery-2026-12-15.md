# iColink 前端产品级审计与体验重构 · 最终交付报告

日期：2026-12-15 · 基线：\`main\` @ \`31e6bcd\`（2.0.0-beta.11）
配套审计与批次记录：[`frontend-audit-2026-12-15.md`](./frontend-audit-2026-12-15.md)（问题全文、弹窗清点、白名单、各批细节）。
状态：**全部改动只在工作树，未提交、未推送、未升版本、未打 Release。**

---

## 1. 完整问题清单

严重度：P0 功能坏/误导；P1 明显增加理解成本；P2 打磨。所有条目均已在对应批次处理，除非“状态”列另有说明。

| 编号 | 页面 | 文件位置 | 问题 | 严重度 | 用户影响 | 修改方案 | 状态 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F-01 | 桌面外壳 | `public/app/shell.js` | `applyDesktopChrome` 被调两次，按钮双绑；`toggleMaximize` 两次 IPC 互相抵消 | P0 | 点「最大化」无反应 | 只在 `start()` 初始化一次 + 幂等守卫 | 完成（真机验证） |
| F-02 | 设置 | `public/app/controllers/settings.js` | 搜索只遍历 `[data-tier="advanced"]` | P0 | 常用项搜不到 | 遍历全部 `.field-group`，无查询恢复高级开关 | 完成 |
| F-03 | 主区窄屏 | `public/styles.css` | ≤560px 隐藏输入区复选框/下拉标签 | P0 | 出现无标签勾选框 | 删规则，由 `flex-wrap` 换行 | 完成 |
| F-04 | 存为模板弹窗 | `public/index.html` | 无关闭 X；回车命中排在前的「取消」 | P0 | 丢输入、无 X | 补 X(`data-close`)；取消改 `type=button` | 完成 |
| F-05 | 全部弹窗 | `public/app.js` | `showSheet` 不判 `open`，重入抛 `InvalidStateError` | P0 | 双击入口抛错 | 已打开直接返回 | 完成 |
| F-06 | 全部弹窗 | `index.html` / `shell.js` / `materials` | 关闭绑定分散；材料预览 Esc 关闭不释放 blob | P0 | 漏绑/资源泄漏 | `[data-close]` 全局委托；22 个 X 补齐；`close` 清预览 | 完成 |
| F-07 | 工作流 | `public/workflows/*`、`styles.css` | 检查器挤占画布、模板/节点无页签 | P1 | 画布窄、层级混乱 | 节点/模板页签、面板可收起、宽 264、收起后 fit | 部分完成（剩余见 §7） |
| F-08 | 触发器 | `index.html`、`triggers-view.js` | 状态语义、测试与执行无区分 | P1 | 误判/误用 | 测试→「测试（不启动）」，状态加「上次 ·」，说明 title，删除红色 | 部分完成（状态区结构未动） |
| D-01 | 侧栏 | `index.html` / `shell.js` | 配置、导航、历史平铺 | P1 | 认知负担 | 会话配置可折叠 + 摘要；统计移品牌行 | 完成 |
| D-02 | 空状态 | `index.html` | 协作模式海报 | P1 | 占屏、三处重复 | 三行行动引导 + 紧凑模式行 | 完成 |
| D-03 | 运行工具栏 | `index.html` / `run-view.js` / `ui.js` | 11 个等重按钮平铺 | P1 | 找不到主操作 | 结果组 / 更多菜单 / 停止警示色放前 | 完成 |
| D-04 | 运行视图 | `index.html` / `run-view.js` | tab 无语义无键盘；结果入口散 | P1 | 读屏/键盘不可用 | `aria-controls`/`tabpanel`/方向键 Home End；结果组 `role=group`「运行结果」 | 完成（不新建聚合弹窗，见 §7） |
| D-05 | 设置 | `index.html` | 长表单无分类；风险项与普通项同级；搜索缺陷 | P1 | 难找/易忽略风险 | 本轮只修搜索（F-02）；分类/风险样式未做 | 部分（见 §7） |
| D-06 | 工作流 | `index.html`、`toolbar.js`、`inspector.js` | 两行工具条拥挤、删除无危险样式、检查器置换 | P1 | 误操作/拥挤 | 删除红色；检查器页签化、可收起 | 部分完成 |
| D-07 | 触发器 | `index.html`、`triggers-view.js` | 顶部动作等重、启用是否保存生效不明 | P1 | 歧义 | 动作说明 title、测试改名、启用说明、删除红色 | 部分完成 |
| D-08 | 输入区 | `index.html`、`composer.js`、`shell.js`、`styles.css` | 环境摘要折叠、cwd 名不副实、附件多一次点击、轮数静默回 4 | P1 | 多点击、误解 | 执行选项成组；cwd 弹窗改名+目录选择器；附件主按钮直连；轮数保留上次合法值并提示 | 完成 |
| D-09 | 状态保持 | `shell.js` | 切视图竞态、runView 不持久化 | P1 | 偶发点击丢失 | 未改（保留为剩余项） | 未做（见 §7） |
| T-01 | 全局 | `index.html`、`i18n.js` 等 | 工作空间/工作目录/允许目录混用 | P1 | 安全语义误解 | 运行目录 / 授权目录 / 项目目录 / 项目文件范围 / 运行工作空间 / 共享路径，中英同步 | 完成（核心入口） |
| T-02 | 概况/触发器 | `index.html` | 静态英文占位与中文键不一致 | P1 | 混语 | 已改中文 | 完成 |
| T-03 | 图标 | `index.html` | 多组按钮共用图标 | P1 | 含义混淆 | 新增 7 个图标并逐一替换 | 完成 |
| A-01 | 图标/按钮 | `index.html` | aria-label 与 title 不一致 | P1 | 读屏与视觉提示不一致 | 10 处对齐；扫描用例守住交互控件 | 完成 |
| A-02 | 运行视图 | `index.html`、`run-view.js`、`shell.js` | tab 缺 `aria-controls`/`tabpanel`/键盘 | P1 | 读屏/键盘不可用 | 补齐语义 + 箭头/Home/End | 完成 |
| A-03 | 向导 | `index.html`、`onboarding.js`、`triggers-wizard.js` | 步骤条 `aria-hidden` | P2 | 读屏不知第几步 | 移除隐藏、加 aria-label 与 `aria-current="step"` | 完成 |

P2 一并处理：附件/目录选择、i18n 缺口（`找到 {n} 组设置`、`没有匹配的设置` 等）、测试函数超行、`stats-btn` 图标语义。
触发扫描发现并修复的真实缺口：`#trg-paths`、`#trg-secret`、`#trg-wiz-paths`、`#trg-wiz-secret`、`#hd-model-manual`、`#harness-more`、`#hd-model` 的标签缺失/空标签。

## 2. 按钮与功能映射表（重复入口处理）

| 功能 | 原入口 | 判定 | 处理 |
| --- | --- | --- | --- |
| 运行目录 / 授权目录配置 | 输入区 `#cwd-btn`、设置、向导第 1 步 | B 主 + 快捷 | 统一进「运行目录与授权目录」弹窗；三处入口保留；加原生选择器（真机 IPC） |
| 新建会话 | 侧栏 `#new-btn` | 保留 | 唯一主入口，保持在会话列表上方 |
| 关闭弹窗 | 头部 X / 底部取消完成 / Esc | A 合并机制 | `[data-close]` 全局委托；确认/未保存两类明确不放 X |
| 运行结果 | 质量 / 材料 / 产出 / 运行工作空间 / 黑板 | 分组保留 + 语义 | `#run-result-actions` = `role=group`「运行结果」；四项各开原弹窗 |
| 运行生命周期 | 续跑 / 存为模板 / 分支 / 导出 | D 重新组织 | 收进 `#run-more` 菜单（`menuitem`，Esc 还焦点）；全隐则整组隐藏 |
| 停止 | `#stop-btn` 排在最右等重 | C 移位改名 | 挪到帮助左侧，`.btn-stop` 警示色；静止样式区分 |
| 统计 | 挂在「最近」标题（`i-spark`） | D 重新组织 | 移到品牌行，换柱状图图标 |
| 项目编辑 | 齿轮（与设置同图标） | C 改名换图 | 铅笔 `i-edit` |
| 附件 | 点按钮先弹菜单二选一 | B 简化 | 主按钮直连文件选择器；新增箭头 `#attach-toggle` 开菜单（文件/文件夹） |
| 视图切换 | 页签 + 概况「查看任务」 | B 主 + 快捷 | 页签键盘可达；概况直跳按钮保留 |
| 触发器测试 / 立即触发 | 两个等重按钮「测试」「立即触发」 | C 改名 | 「测试（不启动）」+ title；「立即触发」title 说明会记入最近 |

## 3. 弹窗验收表（25 个静态 dialog）

| 弹窗 | 关闭手段 | 焦点恢复（Esc/按钮） | 资源清理 / 状态 | 自动化覆盖 |
| --- | --- | --- | --- | --- |
| settings-dialog | X(`data-close`)、保存、Esc | 回触发按钮 | 关闭重开不抛错 | e2e #8/#9/#12 |
| harness-dialog / add-dialog / workspace-dialog | X(`data-close`)（保 id 监听） | 回触发按钮 | 目录弹窗 Esc 关闭回 `#cwd-btn` | e2e #9/#12 |
| save-template-dialog | 新增 X + 取消(`type=button data-close`)；保存为唯一 submit | 原生 dialog | 回车 → `returnValue=ok`；非 ok 不提交 | e2e #9 |
| materials-dialog | X / 完成 / Esc | 原生 dialog | `close` 事件 `clearPreview()` 释放 blob | 代码路径（无专门用例） |
| board-dialog | X / 完成 / `close` 停轮询 | 原生 dialog | `state.boardOpen=false` 停刷新 | 既有逻辑未改 |
| trg-wizard / trg-test-dialog | X（原绑定保留） | 原生 dialog | 向导状态由 `wizardView` 管 | e2e #2；步骤 aria-current 由代码+视觉覆盖 |
| scope-picker | X / 取消 / 应用 | 回触发按钮 | 选择结果写回输入框 | 既有 e2e #3（MCP 范围） |
| onboard | X / 跳过 / 完成 | 原生 dialog | 关闭不标完成；四步切换 | e2e #5（新增步骤 aria 断言） |
| wf-example-dialog | X | 原生 dialog | 示例建成新模板 | e2e #1 |
| help-dialog | X / Esc / F1 | 回 `#open-help` | — | e2e #9 |
| wf-preview-dialog / resume-dialog / branch-dialog | X / 取消 | 原生 dialog | — | 静态清点覆盖（e2e #9） |
| artifacts-dialog / artifact-dialog | X | 原生 dialog | — | e2e #6（打开/完成） |
| quality-dialog | X / 完成 | 原生 dialog | — | 静态清点覆盖 |
| project-dialog | X | 原生 dialog | 内嵌 share-picker 单独关闭不关主弹窗 | e2e #12（扫描）+ 视觉 |
| shared-workspace-dialog | X（补 `data-close`） | 原生 dialog | 关闭停轮询（既有） | e2e #6 |
| export-dialog / stats-dialog | X | 原生 dialog | — | e2e #6（统计） |
| unsaved-dialog | 三选一 + Esc=取消 | 原生 dialog | 不放 X/遮罩关闭（有意） | e2e #1（未保存询问） |
| confirm-dialog | 确认/取消 + Esc=取消 | 原生 dialog | 不放 X/遮罩关闭（有意） | 静态清点要求「不得有 data-close」 |

全局静态守卫（e2e #9）：除上述两个确认类外，所有 dialog 必须有 `[data-close]`。

## 4. 前后视觉对比

- **修改后截图（工作树）**：`e2e/shots/`，覆盖 1440×900 / 1280×800 / 1024×768 / 900×700 / 760×700 / 560×700 / 390×844，浅色 / 深色 / 英文，会话 / 工作流（多缩放档）/ 触发器（三种类型）/ 设置 / 帮助 / 首次向导 / 作品与状态画廊 / 项目弹窗 / 运行目录弹窗 / **已完成但部分失败的运行详情**（1440 与 760）。
- **修改前截图**：与工作树同名，可随时从基线取回：`git show HEAD:e2e/shots/light-sessions-1440.png > before.png`（其余同名文件同理）。关键对比对：
  - `light-sessions-1440.png` / `light-sessions-390.png`：协作模式海报 → 三行引导 + 一行模式；侧栏顶部多了可折叠「会话配置 广播 · 已选 N」；输入区拆成执行选项行与上下文行。
  - `light-workflows-selected.png`：检查器出现「节点 / 模板」页签，宽度 300→264，工具条多一个收起按钮，删除变红。
  - `light-triggers.png`：顶部「测试（不启动）」、红色删除、启用说明、列表状态「上次 · …」。
  - 新增：`light|dark-workspace-dialog.png`、`light|dark-project-dialog.png`、`light|dark-run-failed[-760].png`。

## 5. 测试结果

| 命令 | 结果 | 说明 |
| --- | --- | --- |
| `npm test` | **通过** 1,594 项：1,571 通过 / 0 失败 / 23 跳过 | 既有 23 项按环境跳过；无新增失败 |
| `npm run test:e2e` | **通过 12/12** | 新增 #8 桌面桥单次初始化+目录选择+设置搜索；#9 弹窗约定；#10 输入区分层；#11 信息架构；#12 无障碍扫描（含 aria/title 一致性） |
| `node --test e2e/desktop.e2e.mjs` | **通过 1/1** | 真实 Electron 45：最大化/还原/最小化、`pick-directory` IPC 全链路（选中/取消/仅目录）、关闭窗口；启动用测试垫片绕过受限会话锁 |
| `npm run visual:check` | **通过** | 无溢出/越界/遮罩；截图矩阵见 §4 |
| `npm run lint` | **通过** 0 error / 90 warning | 等于基线 90，无新增（测试超行用抽 helper 消除） |
| `npm run deps:check` | **通过** 0 环 | 249 模块 / 837 依赖 |
| `npm run format:check` | **通过** | 所有文件符合 Prettier |
| `npm run lint:strict` | 未通过（存量 90 warning） | 与基线一致，不属于本次可清零范围 |
| 系统原生目录选择窗鼠标点选 / 真实 harness CLI 的 `visual-run.mjs` | 未执行 | 见 §7 |

## 6. 修改范围证明

- **受跟踪改动 24 个文件（+ 新增 4 个文档/测试文件）**，全部在允许范围：
  - 前端：`public/index.html`、`public/styles.css`、`public/i18n.js`、`public/app.js`、`public/app/shell.js`、`public/app/ui.js`、`public/app/controllers/{composer,materials,onboarding,projects,run-stream,run-view,settings}.js`、`public/trigger-test-view.js`、`public/triggers-view.js`、`public/triggers-wizard.js`、`public/workflows/{editor-dom,inspector,runtime,toolbar}.js`
  - 桌面桥（最小）：`desktop/preload.cjs`（仅新增 `pickDirectory` 与注释更新）；`desktop/main.js`（仅新增 `icolink:pick-directory` 一个 `ipcMain.handle` 块，`diff` 为纯新增 11 行）
  - 测试：`e2e/ui.e2e.mjs`、`e2e/visual.mjs`（新增截图用例）
  - 新增文件：`e2e/desktop.e2e.mjs`、`e2e/electron-harness.mjs`（测试垫片）、`docs/architecture/frontend-audit-2026-12-15.md`、本文件
- **`git diff --name-only` 中不存在** `src/**`、`bin/**`、`scripts/**`、`package.json`、`package-lock.json`、`CHANGELOG.md`、`.github/**`、`.dependency-cruiser.cjs`。
- 未修改任何 API 请求/返回语义、数据库或持久化格式、权限/沙箱/预算/调度/Agent 执行逻辑；目录选择后的校验仍完全交给既有 `/api/settings` 与 `/api/projects`；向导第 1 步「完成时加入授权目录」是原有行为，仅改提示文案。
- 没有引入依赖、没有新增需要改服务端 `STATIC_FILES` 白名单的 public 文件（目录选择助手并入已有 `public/app/ui.js`；「更多」菜单也在 `ui.js`）。
- 未升版本号、未打 Release、未提交、未推送。
- 中间一度被越界/告警问题卡住并处理：新文件 `dir-picker.js` 会 404 → 并入 `ui.js`；`shell.js` / `settings.js` / 测试函数触及 800/200 行阈值 → 抽 helper 而非放宽规则。

## 7. 剩余问题（如实）

1. **电子系统原生弹窗的窗口外观与鼠标点选**没有自动化；真机测试用主进程替换 `dialog.showOpenDialog` 的返回值覆盖了 IPC 契约、只允许目录、取消不改表单与界面接线。建议发版前手点一次真实选择框。
2. **未新建「运行结果」聚合弹窗**：四类结果（产物/材料/质量/黑板）各有独立接口与弹窗，硬聚合需新增读接口或复制四套渲染，会改变各类数据呈现语义（任务书 D-05 禁止）；采用分组入口 + `role=group` 语义 + 结果族 / 生命周期动作分离作为落地方式。D-05 的设置分类导航、风险区块；F-07 的节点缩放下限；D-07 的右侧状态区改版；D-09 的视图竞态与 runView 持久化 留作后续。
3. `visual-run.mjs`（真实 harness 运行中的动态截图）需要本机装有可用 Agent CLI，本次未执行；本次 `visual:check` 用假 core 的「已完成但部分失败」记录覆盖了完成/失败/待人工界面。
4. `npm run lint:strict` 仍因存量 90 个 warning 不通过（与基线持平）。
