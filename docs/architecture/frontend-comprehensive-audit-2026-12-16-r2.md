# 前端综合审计（第二轮，2026-12-16，C-10 完成后）

- **仓库**：`icolink`，分支 `main` @ `31e6bcd`（2.0.0-beta.11），工作树包含 Batch 1–7、C-01~C-10 的全部改动（69 个变更文件，未提交、未推送、未升版本）。
- **范围**：`public/**`、`e2e/**`、`desktop/**`、前端相关 `test/**` 与 `docs/**`，以及 C-10 新增的 `src/**` 接口字段（只读核对）。
- **方法**：全量门禁读数 + 静态扫描（ID/ARIA/按钮/表单/危险 API/请求与写操作盘点）+ 关键控制器逐行复核 + 用脚本复现可疑路径。
- **本文档为只读审计产物**：仅新增本文件，没有修改任何代码或测试。

## 1. 结论摘要

- **无 P0 / P1**；安全基线、请求层统一、在途保护与无障碍基础仍成立。
- C-01 ~ C-10 全部有实现且能对应到测试：C-01~C-07 见 `frontend-comprehensive-audit-2026-12-16.md` §8，C-08/C-09 见 §9，C-10 见 §10。
- 本轮新发现 **2 项 P2 + 8 项 P3**，集中在三类：
  1. **本地合成的动态文案绕过了 i18n 守卫**（A-01 / A-10）：C-10 的反向断言只覆盖服务端词表与固定映射，`validateDraft` / `connectBlockedError` 生成的中文插值句在英文界面仍整体回落中文（实测 30 种），另有 `EXTRACT_STATUS_TEXT.busy` 等遗漏；
  2. **少数在途请求缺序号/目标校验**（A-02 / A-07 / A-08 / A-09）：切运行/关闭重开面板后旧响应可能落到新界面，其中续跑方案的旧响应可能把确认框指向已离开的运行；
  3. **少量无障碍细节**（A-04 / A-05 / A-06）：跳过主内容链接在两个视图失效、动态参数弹窗无名、检查器页签无方向键。
- 质量门禁读数保持上一轮水平：`npm run lint` 0 error / 69 warning（`public/**` 0 条），单测 1,601 项，UI E2E 51/51，桌面 E2E 1/1，`visual:check` 通过。

## 2. 发现清单

### A-01（P2）英文界面下工作流编辑器的校验与连线提示仍整体回落中文

- **证据**：
  - `public/workflow-model.js` 的 `connectBlockedError`（L265–282）与 `validateDraft`（L404–568）返回的是**运行时拼接**的整句，例如 `` `${label} 还没有写任务说明` ``、`` `${label} 只能连一个上游任务` ``、`` `流程成环：${cycle.join(' → ')}` ``、`` `节点 id 重复：${node.id}` ``、`` `${metaOf(to).label}只能由任务节点连入` ``；
  - 界面用 `notify(t(problems[0].message), 'error')` / `t(result.error)` 查询 EN 表（`workflows/runtime.js` L44/L414、`workflows/canvas-events.js` L23/L144），但 EN 表只登记了不带插值的裸句（如「画布是空的：先添加一个任务节点」「这条边已经存在」），这些拼好的整句一条都查不到；
  - 另外 `workflows/toolbar.js#renderProblems` 对 `nodeId === ''` 的问题行直接 `h('span', '', item.message)`，没有调用 `t()`，空画布提示在英文界面直接显示中文（即使 EN 表里有对应键）。
  - 本次用 `validateDraft` / `connect` 枚举了 30 种可渲染句（如 `「任务一」 还没有写任务说明`、`「条件」 只能连一个上游任务`、`「任务一」 依赖的 zzz 不存在`、`「汇合」 至少要连两个上游任务`、`文件输入只能连到任务或子工作流节点`），在 EN 表中全部未命中。
- **影响**：英文界面在工作流编辑器的核心反馈路径（保存/运行前校验、连线被拒、问题列表）出现中文，且这是 C-10「动态 i18n 边界」尚未覆盖的一类——静态测试只扫 `t('字面量')`，这类「先拼字符串、再传变量」的调用完全在守卫之外。
- **建议**：把校验/连线错误改为 `{ key, params }`（或稳定 code + 参数），渲染时 `t(template, params)`；`renderProblems` 的无节点行也要走 `t()`；`test/i18n.test.js` 增加一条「在 EN 语言下对这些生成句断言无 CJK」的守卫，防止再漏。E2E 第 29 条目前只覆盖服务端 code 错误，可顺带扩一条本地校验。

### A-02（P2）续跑方案在途切换运行，旧方案仍会弹框并把 `resumeId` 指回旧运行

- **证据**：`public/app/controllers/run-actions.js#openResume`（L26–50）在请求 `resume-plan` 前持有 `resumeBtn.disabled`，但 await 返回后没有校验 `state.run?.id === run.id`，也没有请求序号；随后直接 `state.resumeId = run.id; ... showSheet(ui.resumeDialog)`。
- **复现路径**：看运行 A → 点「续跑」（`resume-plan` 较慢）→ 在结果回来前点历史记录切到运行 B（历史列表未被锁）→ 旧响应回来，界面盖出续跑确认框，显示的是 A 的方案，确认后 `POST /runs/A/resume`。用户以为在操作 B。
- **建议**：记录 `const runId = run.id`，返回后若 `state.run?.id !== runId` 或序号已变则丢弃响应（同时按新运行的按钮状态恢复禁用态）；`doResume` 的请求也可以带上该检查。

### A-03（P3）非 JSON 错误响应在英文界面显示为「Http.」

- **证据**：`public/error-i18n.js#responseError`（L191–205）初始化 `code = 'http'`、`message = t('请求失败（{status}）')`，但 EN 表没有 `http` 这个键，`localizeApiError('http', message)` 落到 `humanize('http')` → `"Http."`。
- **实测**（Node 直接调用 `handleApiResponse`）：
  - 英文：`Response 502 text/html` → `error.message = "Http."`、`code: "http"`、`status: 502`、`serverMessage: "Request failed (502)"`；
  - 中文：同一响应 → `"请求失败（502）"`。
- **影响**：本地服务偶发返回非 JSON（崩溃页、静态 404、代理错误）时，英文用户拿到的是一句没有信息量的 `Http.`。
- **建议**：`code === 'http'` 保留已本地化的 `message`（不进入 `humanize`），或给 `http` 登记英文模板并保留状态码；补一条 `error-i18n.test.js` 非 JSON 用例。

### A-04（P3）「跳到主内容」链接在工作流 / 触发器视图失效

- **证据**：`public/index.html` L154 `<a class="skip-link" href="#stage">`；目标 `#stage` 只属于会话视图，`public/app/shell.js#applyViewChrome`（L213–228）在 `next !== 'sessions'` 时把 `ui.stage.hidden = true`。`hidden` 元素不可聚焦，所以在这两个视图按跳过链接不会有任何效果。
- **建议**：让跳过链接指向当前视图的主容器（`setView` 时同步更新 `href`，并给 `#view-workflows` / `#view-triggers` 加 `tabindex="-1"`），或在三个视图外包一层统一的 `<main>`。

### A-05（P3）动态创建的「运行参数」弹窗没有可访问名称

- **证据**：`public/workflows/runtime.js#askParams`（L78–150）动态创建 `<dialog class="sheet wf-param-dialog">`，内部 `h('h2', '', t('运行参数'))` 没有 `id`，dialog 也没有 `aria-labelledby` / `aria-label`。现有静态守卫只检查 `index.html` 里的 25 个静态 dialog，未覆盖动态弹窗。
- **建议**：生成唯一 id 并给 `h2`、`dialog` 绑定 `aria-labelledby`；静态测试可补一条「动态 dialog 必须带 aria-label(ledby)」的源码断言。

### A-06（P3）工作流检查器页签缺少方向键与 roving tabindex

- **证据**：`public/workflows/inspector.js`（L431–460）每次渲染生成 `role="tablist"` + 两个 `role="tab"` 按钮，只绑了 `click`，没有 `ArrowLeft/ArrowRight`，两个按钮都保持可 Tab 聚焦（没有 `tabIndex` 切换），也没有 `tabpanel` / `aria-controls`；与运行视图页签、统计审计页签的实现不一致。
- **建议**：复用统一的页签键盘逻辑（方向键 + 单 tab 停靠 + 焦点跟随），或把这两个切换按钮降级为普通按钮（`aria-pressed`），不要声明不完整的 tab 语义。

### A-07（P3）工作空间面板在途加载关闭后切运行重开会卡在「正在读取…」

- **证据**：`public/app/controllers/workspace.js` L16 用全局 `loadPending` 防重入；L44 `load()` 在 `ctx.loadPending` 为真时直接 return；`open()`（L26–36）先显示「正在读取…」再 `await load(ctx)`，没有重置 pending。
- **复现路径**：打开运行 A 的工作空间（`/workspace` 响应慢）→ 关掉弹窗 → 切到运行 B → 立刻打开工作空间：`open()` 设好占位后 `load()` 被 `loadPending` 挡住返回；A 的响应回来时 `current()` 因 `runId` 不同而丢弃；B 的面板一直停在「正在读取…」且内容为空，只能手动点刷新。
- **建议**：`open()` 路径不受「刷新按钮在途」的 `loadPending` 限制（或每次 `open` 递增 `workspaceSeq` 并允许新加载）；`loadPending` 只用于防止连点刷新。

### A-08（P3）导出弹窗关闭后为新目标重开，旧响应会写进新弹窗

- **证据**：`public/app/controllers/export.js#doExport`（L61–98）只禁用 `ui.exportGo`，没有请求序号，也不校验 `state.exportTarget` 是否仍是发起时的目标；完成后直接写 `state.exportDir`、`ui.exportNote.textContent = t('已导出：{path}…')` 并 `notify`。`open` 只重置正文不重置序号。
- **复现路径**：对运行 A 点导出（附件打包较慢）→ Esc 关闭 → 对运行 B 打开导出弹窗 → A 的响应回来，B 的弹窗里出现 A 的导出路径与「导出完成」提示，`state.exportDir` 也被 A 的输入覆盖。
- **建议**：增加 `exportSeq` 并在写 UI/状态前校验 `seq` 与 `state.exportTarget` 快照；对话框关闭不会取消请求，但旧结果应只记录不写当前面板。

### A-09（P3）两处次要写操作仍没有在途锁

- **证据**：
  - `public/workflows/runtime.js#removeTemplate`（L508–536）：确认后直接 `DELETE`，期间工具栏删除按钮未禁用、也没有 `removing` 标志；再次点击会再弹确认框并可能发第二次 DELETE。
  - `public/workflows/templates.js#createFromExample`（L181–213）：只禁用了当前点击的示例按钮；对话框里其它示例按钮仍可点，连续点两条示例会并发两次 `POST /api/workflows`，创建出两份模板。
- **建议**：参考触发器 `removing` / 保存 `state.saving` 的做法加锁并给按钮 `aria-busy`；示例创建共用 `creating` 标志或在请求期间禁用示例区所有按钮。

### A-10（P3）本地映射与服务端自由文本的英文覆盖残余

- **证据**：
  - `public/app/format.js` L79 `EXTRACT_STATUS_TEXT.busy = '解析队列已满'` 在 EN 表无映射，`extractLabel('busy')` 在英文界面回落中文（解析队列满时附件/产物状态可见）。
  - `public/app/controllers/audit.js` L247 布尔详情渲染为 `'是'`（未走 `t('是')`），英文界面审计详情出现单个汉字。
  - 服务端自由文本仍未结构化：`run-view.js` L161 `run.note`、`audit.js` L238 `record.reason`、`materials.js` L70/L147 `item.reason`、`channels.js` L177 `step.failure.reason`、`session-list.js` L352 `harness.authDetail`（title）、`triggers-controller.js` 的跳过 `data.reason`。这些在英文界面仍可能显示中文，属于 §10.5 已记录的边界，但其中 `format.js` 的 `busy` 和审计布尔值是遗漏的静态键，应直接补进 EN 表。
- **建议**：先补两条本地漏译；把 `run.note` / `record.reason` / 跳过原因等按 C-10 的 code + 参数模式逐个迁移，或至少在 README/报告里明确「仅中文」范围。

## 3. C-01 ~ C-10 闭环复核

| 项 | 复核结果 |
| --- | --- |
| C-01 | `artifacts.js#download` 与 `audit.js#exportAudit` 保留 `fetch`（P-312 登记要求）但统一走 `handleApiResponse`、120 秒超时、401 回启动页、断网亮连接条；E2E 41/42 覆盖。 |
| C-02 / C-05 | 触发器 `firing/testing/removing` 与 `updateActions`、运行/恢复按钮锁在代码中均在，E2E 43/45/51 覆盖。 |
| C-03 | 共享预检/创建互锁、`sharePreviewSeq`、路径/目标变化清预检均在；E2E 44 覆盖。 |
| C-04 | `loadRecovery` 仅 404 静默，其余 `noteBackgroundError`；E2E 45 覆盖。 |
| C-06 / C-07 | 本次静态扫描：`index.html` 174 个按钮全部显式 `type`；skip link、`#stage tabindex="-1"`、三个视图 `h1` 均在（skip link 目标问题见 A-04）。 |
| C-08 | `npx eslint public` 0 条；`i18n.js` 文件级 `max-lines` 豁免注释存在；`public` 最大控制器 968 行（settings.js），无新增告警。 |
| C-09 | `e2e/ui.e2e.mjs` 51 条全部在；测试清单见第 4 节。 |
| C-10 | `missingCode/missingRoots`、`source.code/params`、`PROBE_ERRORS` 与 `test/i18n.test.js` 3 条新守卫均在；反向守卫覆盖服务端词表与 `AUDIT_EVENT_TEXT`，但未覆盖本地拼接句（见 A-01）。 |

## 4. 门禁与测试读数（2026-12-16，工作树自 C-10 后未再改代码）

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,601 项：1,576 通过 / 2 失败 / 23 跳过；两条失败为既有后端计时偶发（`lifecycle.test.js` B01、`runner.test.js` T02），单跑 `lifecycle+runner` 41/41 通过 |
| `npm run test:e2e` | **51/51 通过** |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过 |
| `npm run visual:check` | 通过（12 档尺寸 + 加载态 + 长文本压力，无溢出/越界/遮罩） |
| `npm run lint` | 0 error / **69 warning**（`public/**` 0 条；剩余在 `src/` 40 文件、`bin/` 1、后端 `test/` 4、`e2e/ui.e2e.mjs` 1 文件 3 条） |
| `npm run deps:check` / `format:check` | 0 环（249 modules / 856 dependencies）/ 通过 |
| 前端静态扫描（本次新跑） | 598 个 HTML id 无重复；JS 引用的 `getElementById` 缺失 0；`index.html` 25 个 dialog 均有 `aria-labelledby`；174 个 button 均有可访问名或由脚本动态设置文本；`public/**` 无 `innerHTML`/`outerHTML`/`eval`/`new Function`/`document.write`/内联事件；`.showModal(` 仅 `public/app/dom.js:20`；无 `target="_blank"` |

## 5. 已核验的良好实践

- 动态文本全部 `textContent` / `elem()` 构造，没有拼 HTML 字符串；令牌只从 URL hash 读取一次并清除 hash，存 `sessionStorage`；401 统一回启动页并清错误提示路径一致。
- 请求层 `api` / `apiBlob` / `handleApiResponse` 具备 60 秒默认超时、GET 断线重试一次、离线/超时/非 JSON 兜底；上传、流式输出、产物下载、审计导出分别有独立超时与共享响应处理。
- 重要写操作普遍有在途锁/序号：工作流保存/运行/预演、触发器保存/触发/测试/取消/删除、共享预检/创建/撤销、MCP 删除、工作空间加载/冻结、上传并发占位、审计导出、产物预览翻页、模型与能力探测；列表渲染用内容指纹跳过重建并恢复焦点。
- 无障碍基础：25 个静态 dialog 有可访问名、72 个装饰 SVG 均 `aria-hidden`、9 个提示区 live region、关键字段 `aria-describedby`/`aria-invalid`、菜单与页签方向键（运行视图/统计审计）并恢复焦点、焦点环浅/深对比度静态断言通过。
- 响应式与动效：12 档尺寸矩阵 + 320/360/390 窄屏 + 弹窗窄尺寸 + 长文本压力全部通过；有 `prefers-reduced-motion` 规则。

## 6. 建议后续顺序

1. **A-01（P2）**：先修工作流校验/连线文案的英文覆盖，并补反向守卫；这是英文界面可见面最大的一处缺口。
2. **A-02（P2）**：`openResume` 加运行 id / 序号校验，避免把旧运行的确认框带到新运行上。
3. **A-03 / A-10 的本地两条**：`http` 哨兵错误、`EXTRACT_STATUS_TEXT.busy`、审计布尔「是」都是小改动，可顺手补进 `error-i18n.test.js` / EN 表。
4. **A-04 / A-05 / A-06**：三处无障碍修补，低风险。
5. **A-07 / A-08 / A-09**：补序号/在途锁或在文档中记录为已知低概率竞态。
6. 人工复核项仍保持：真实屏幕阅读器（NVDA / VoiceOver）走查、真实浏览器 200% 缩放、OS 原生目录选择对话框手测。

## 7. 相关文档

- 上一轮综合审计（C-01~C-10 修复记录）：`docs/architecture/frontend-comprehensive-audit-2026-12-16.md`
- 第一轮综合审计：`docs/architecture/frontend-audit-2026-12-15.md`
- 第二轮可靠性审计：`docs/architecture/frontend-reliability-audit-2026-12-15.md`
- 本轮为只读审计：仅新增本文件；工作树代码与测试未变。

---

## 8. A-01 ~ A-10 修复记录（2026-12-16）

范围：按 §6 顺序修复 §2 的全部发现。改动仍在工作树，未提交、未推送、未升版本；为 A-10 的结构化字段涉及 `src/registry.js`、`src/server.js`、`src/triggers/manager.js`、`src/routes/triggers.js`、`src/types.js`，没有新增 `public/**` 文件。

### 8.1 修复对照

| 编号 | 状态 | 改动 |
| --- | --- | --- |
| A-01 | 已完成 | `public/workflow-model.js` 导入 `t()`，`connectBlockedError` / `connect` 错误与 `validateDraft` 所有消息（含插值）改为**生成时**用 `t(模板, 参数)` 本地化，中英文 `message` 都保持可读；`public/i18n.js` 补 33 条工作流校验/连线英文模板（含 `{kind}` / `{label}` / `{dep}` / `{id}` / `{max}` / `{path}`）。`test/i18n.test.js` 新增工作流生成句 EN 无 CJK 守卫（穷举节点类型 × 连线组合 + 13 组校验场景）。 |
| A-02 | 已完成 | `public/app/controllers/run-actions.js#openResume` 记住 `runId`，`resume-plan` 返回后校验 `state.run?.id === runId` 才设置 `resumeId` 与弹框；E2E 52 覆盖「方案在途切运行后不弹旧方案」。 |
| A-03 | 已完成 | `public/error-i18n.js` 对 `code === 'http'` 的哨兵不再走 `humanize`：英文返回带状态的 `请求失败（{status}）` 本地化句，中文保留原文；EN 表补 `http` 兜底。`test/error-i18n.test.js` 新增 502 非 JSON 中英文用例。 |
| A-04 | 已完成 | `index.html` 给 skip link 加 `id="skip-link"`、给 `#view-workflows` / `#view-triggers` 加 `tabindex="-1"`；`ui.js` 登记 `skipLink`；`shell.js#applyViewChrome` 按当前视图同步 `href`（`#stage` / `#view-workflows` / `#view-triggers`）；`styles.css` 把 `.view:focus` 与 `.stage:focus` 一起去轮廓。静态断言 + E2E 54 覆盖。 |
| A-05 | 已完成 | `public/workflows/runtime.js#askParams` 动态弹窗加 `aria-labelledby="wf-param-title"`，标题 `h2` 加同名 `id`；`test/ui-static.test.js` 新增静态断言，E2E 54 用带参数模板点预演实际打开参数弹窗验证。 |
| A-06 | 已完成 | `public/workflows/inspector.js` 检查器页签补 roving `tabIndex`、`aria-controls`、`tabpanel` 与 `aria-labelledby`；页签容器处理 `ArrowLeft/Right/Home/End`，切换后重新聚焦新页签（页签会整块重建，旧按钮焦点不能丢）。静态断言 + E2E 54 覆盖。 |
| A-07 | 已完成 | `public/app/controllers/workspace.js#load(ctx, { force })`：`open()` 用 `force` 永远发起自己的加载；`loadPending` 仅防连点刷新，`finally` 按 `seq === workspaceSeq` 才释放忙态，旧加载不再挡住新打开。E2E 53 覆盖「关闭 A 加载 → 切 B 重开」。 |
| A-08 | 已完成 | `public/app/controllers/export.js` 控制器闭包新增 `exportSeq`；`open()` 递增序号、重置 `exportGo` 禁用/`aria-busy`；`doExport()` 捕获序号并在写 `state.exportDir` / `exportNote` / toast 与 finally 前校验序号。E2E 53 覆盖「A 导出在途关闭，B 重开旧结果不写新弹窗」。 |
| A-09 | 已完成 | `public/workflows/editor-state.js` 增加 `deletingTemplate` / `exampleCreating`；`runtime.js#removeTemplate` 在途锁住删除按钮并 `aria-busy`；`templates.js#createFromExample` 在途禁用示例区所有按钮并标 `aria-busy`、共享 `exampleCreating` 锁。E2E 55 覆盖两条路径。 |
| A-10 | 已完成（结构化 + 英文兜底） | ① `public/i18n.js` 补 `解析队列已满` 等本地漏译、材料解析/预览全部静态原因、失败分类全部原因短句、凭据冲突模板、触发器跳过模板、10 条静态 `run.note` 英文；`audit.js` 布尔详情改用 `t('是')`。② `format.js` 新增 `serverNoteText`：能查表就翻译，英文界面查不到的中文服务端摘要返回空串不裸露（中文界面原样返回）；接入 `run-view.js`（抬头/收尾 toast）、`materials.js`、`audit.js#auditRow`、`triggers-view.js`（`lastReason` / `lastError`）。③ `channels.js`、`diagnostics.js#shortFailureText` 对失败分类结论走 `t()`。④ 凭据冲突：`registry.js` 导出 `credentialConflictKeys`，`finishInspect` / `publicHarness` 增出 `authDetailKeys`，`session-list.js` 按当前语言拼句；`types.js` 补字段说明。⑤ 触发器跳过原因：`manager.js` 的 6 类 skip 结果增加 `reasonCode` / `reasonParams`，`routes/triggers.js` 200 skipped 响应透传，`triggers-controller.js#skipReasonText` 按 code 拼句（错误型仍走 `localizeApiError`）。 |

### 8.2 测试补充

- 单测：`test/i18n.test.js` +2（工作流生成句 EN 无中文、A-10 本地映射与 `serverNoteText`）；`test/error-i18n.test.js` +1（非 JSON 502）；`test/ui-static.test.js` +1 新测试（A-05 / A-06）并扩展 C07 断言（A-04）；`test/registry.test.js` 补 `credentialConflictKeys` 断言。单测总数 1,601 → **1,605**。
- E2E：`e2e/ui.e2e.mjs` 51 → **55** 条。新增 52「续跑方案在途切运行，旧方案不再弹框（A-02）」、53「工作空间与导出换目标重开后旧响应不写新面板（A-07 / A-08）」、54「跳过链接目标、检查器页签方向键、参数弹窗名称（A-04 / A-05 / A-06）」、55「示例创建与删除模板在途禁用（A-09）」。

### 8.3 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,605 项：1,581 通过 / 1 失败 / 23 跳过。连续两次全量运行分别只挂了 1 条**既有后端偶发**（一次 `test/mcp-protocol.test.js` 714 `write EOF`，单独跑 8/8 通过；一次 `test/lifecycle.test.js` B01 kill_timeout，`lifecycle+runner` 单独跑 41/41 通过），前端相关 107 项（i18n / error-i18n / workflow-model / registry / triggers / c03 / ui-static）全部通过。 |
| `npm run test:e2e` | **55/55 通过** |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过 |
| `npm run visual:check` | 通过（无溢出/越界/遮罩） |
| `npm run lint` | 0 error / **69 warning**（与修复前持平，`public/**` 0 条；`e2e/ui.e2e.mjs` 仍是既有 3 条文件级/早期用例告警，新增 4 条用例均未超过 200 行） |
| `npm run deps:check` / `format:check` | 0 环（249 modules / 861 dependencies）/ 通过 |

### 8.4 仍属边界的项

- A-10 中动态插值的服务端自由摘要（如 `run.note` 的「预算用尽（…）」、触发器 `lastError` 的限频原因、`describeReason` 的 `{detail}` 等）在英文界面会被 `serverNoteText` **省略**而不是翻成中文，因此不再裸露中文，但也没有完整英文句；若需要逐条英文摘要，仍需把 orchestrator / budget / synthesis / recovery 的生成点改成稳定 `code + params`。
- `step.error` / CLI 原始 stderr / Harness 输出属于运行数据，不做翻译（技术详情照常保留原文）。

---

## 9. A-10 收尾：运行说明与触发器原因的结构化补完（2026-12-16）

范围：落实 §8.4 第一条——把 orchestrator / budget / synthesis / recovery / triggers 的动态运行说明从「英文界面整条省略」改为服务端带稳定 `code + params`、界面按当前语言拼句。改动仍在工作树，未提交、未推送、未升版本；新增 `src/note-parts.js`，没有新增 `public/**` 文件。

### 9.1 运行说明 `noteParts`

| 项目 | 改动 |
| --- | --- |
| 存储与投影 | 新增 `src/note-parts.js`（`notePatch` / `appendNotePatch` / `sanitizeNoteParams` / `sanitizeNoteParts`）；`RunRecord` / `publicRun` / `sanitizeStoredRun` / `createRun` 全部带 `noteParts: [{code, params}]`。`updateRun` 收到 `note` 时同步替换（无 `noteParts` 就清空，避免旧 code 把新说明渲染成上一句）；`finishRun` 新增可选第 5 参 `noteParts`；`adoptOrphanRuns` 清空片段。 |
| 生成点 | `budget-gate`（stop / pause / degrade / grant，参数为 breach 的 key/used/limit、降级动作码、授权项列表；`budget.js` 补 `changes.actions` 与 `appliedItems`）、`dependencies`（count/ids）、`synthesis`（重试 index/error、失败 error/failures，成功恢复原片段）、`graph-persist`（待人工 count/titles、质量检查 reason）、`strategies`（`onNote(text, code?, params?)`：接力空产出 name、圆桌共识 round）、`orchestrator`（分支 `run_branched`、续跑 `resume_reused` / `resume_demoted` / `resume_missing`、任务失败连带、复核改满、规划不合法 / 退化广播 / 直接放弃、续跑图无效、编排异常、沙箱与资源上限不可用）、`recovery`（`planRecovery` 每条原因带 `reasonCode`/`reasonParams`；恢复运行 `run_recovered` 包装恢复原因；`recovery` 落盘清洗保留这两个字段）。中文 `run.note` 文本保持原样，旧客户端、CLI、MCP 与既有测试断言不变。 |
| 前端拼句 | `public/app/format.js` 新增 `RUN_NOTE_TEMPLATE`（24 个 code 模板，导出给守卫测试）、`runNoteText(run)`：中文界面直接返回 `note`；英文界面按 `noteParts` 用模板拼句（预算违约/降级/授权、依赖等待、汇总重试/失败、待人工、接力/圆桌、任务图事件、分支、续跑、恢复），无片段或旧记录回退 `serverNoteText`。`run-view.js` 两处备注展示改用 `runNoteText(run)`。 |
| 词表 | `public/i18n.js` 新增 68 条英文映射：上述模板与子句（预算标签、动作、分支子句、恢复原因模板、续跑子句等）以及接力预算收尾等静态说明。 |

### 9.2 触发器原因与跳过原因

| 项目 | 改动 |
| --- | --- |
| 服务端 | `manager.js` 的 `#fireUnlocked` / `#arm` 为手动、定时（everySec）、文件变化（path/relative）三类触发原因带 `reasonCode`/`reasonParams`；跳过原因带 `trigger_min_interval`、`trigger_max_runs`、`trigger_template_missing`、`watch_missing`、`watch_no_scope`、`watch_outside`、`watch_runtime_error`、`watch_error`、`watch_truncated`（`watch.js` 截断回调带 `dirs/maxDirs/maxDepth`）；`recordRun` / `recordSkip` 持久化 `lastReasonCode/lastReasonParams/lastSkipCode/lastSkipParams`，`triggers/schema.js` 清洗，`triggerSummary` 下发。 |
| 前端 | `public/triggers-format.js` 新增 `TRIGGER_REASON_TEMPLATE` / `SKIP_DETAIL_TEMPLATE`、`triggerReasonText(trigger)`、`skipDetailText(trigger)`，`describeReason` 优先用结构化 `skip` 拼句（`trigger-health` 透传），旧记录回退原文；`triggers-view.js` 的「触发原因 / 原因」两行改用上述函数，不再用 `serverNoteText` 丢证据。 |

### 9.3 测试与验证

- 单测：`test/i18n.test.js` 新增 3 条（40 个模板键全部在 EN 表；`runNoteText` 中英文拼句；`triggerReasonText` / `skipDetailText` 中英文拼句）；`test/budget-gate.test.js`、`test/dependencies.test.js`、`test/triggers.test.js` 补 `noteParts` / `lastSkipCode` 断言；`test/recovery.test.js` 新增恢复原因 code 用例。单测总数 1,605 → **1,609**。`test/types.test.js` 的字段一致性先拦下 `PublicRun` 漏写 `noteParts`，已补类型注释。
- 验证读数：`npm test` **1,609 项：1,586 通过 / 0 失败 / 23 跳过**；`npm run test:e2e` **55/55 通过**；`e2e/desktop.e2e.mjs` 1/1；`npm run visual:check` 通过（首次因机器忙碌等待字体超时，复跑通过）；`npm run lint` 0 error / **69 warning**（与收尾前持平，`public/**` 0 条；`recovery.js` 两个复杂度回归拆出 `autoResumeReason` / `recoveryReasonRef`，`sanitizers` 行数回归把清洗函数移入 `note-parts.js`）；`npm run deps:check` 0 环（250 modules / 872 dependencies）；`format:check` 通过。

### 9.4 收尾后仍属边界的项

- 审计记录里 `run.end` 的 `reason` 仍取 `run.note` 字符串、`recovery` 事件的 `detail` 仍为中文整句，英文界面在审计列表中会被 `serverNoteText` 省略（没有结构化字段可拼）。
- 质量检查弹窗的规则明细（`task-graph/quality.js` 的中文句子）、续跑弹窗的 `plan.summary`（`describeResume`）、材料动态原因（未知解析状态 / 内容嗅探不一致等）仍是服务端中文自由文本；它们是列表/详情内容而不是运行摘要，本轮未迁移，已列入第三轮前端审计范围复核。
- `step.error` / CLI 原始 stderr / Harness 输出属于运行数据，保持原文不翻译（与 §8.4 一致）。
