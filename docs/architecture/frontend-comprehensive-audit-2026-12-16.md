# iColink 前端综合审计报告（2026-12-16）

> 审计时点：2026-12-16 11:05（GMT+8），Batch 1–7 完成后。
> 仓库：`icolink`，`main` @ `31e6bcd`，版本 `2.0.0-beta.11`；Batch 1–7 改动仍在工作树，未提交、未推送。
> 性质：**只读综合审计**。本次未修改任何 `public/**`、`e2e/**`、`test/**`、`src/**`、`bin/**`、`scripts/**`、`desktop/**`、`package.json`、`CHANGELOG.md`，只新增本报告。

---

## 1. 结论摘要

- **总体结论**：前端可进入交付前收尾阶段。前两轮审计（第一轮产品级重构、第二轮可靠性 R2-01~R2-38）的 P0/P1 缺陷均已关闭；本次**未发现新的 P0 / P1 缺陷**。
- **本次新发现**：**3 项 P2**（可靠性/一致性残留）、**7 项 P3**（打磨与治理项），详见 §4。
- **主要风险集中在三处**：
  1. 两条下载类直连 `fetch`（产物下载、审计导出）未完全接入统一请求层：产物下载**没有超时、没有离线连接条、401 不回启动页**，网络异常时直接显示浏览器英文原生错误；审计导出有超时但同样缺 401/连接状态处理（C-01）。
  2. 触发器「立即触发 / 测试」只有 DOM `disabled`，15 秒后台刷新会通过 `view.updateActions()` 把按钮重新启用，慢请求期间可重复提交（C-02）。
  3. 项目共享「预检 / 建立共享」的在途状态互相覆盖：预检响应可能重新启用创建按钮；服务端没有重复共享校验，可能重复建立共享（C-03）。
- **安全与无障碍基础良好**：强 CSP、无 `innerHTML` / 内联脚本 / 内联事件 / 内联样式；桌面桥最小暴露且开启 `sandbox` + `contextIsolation`；25 个弹窗全部有 `aria-labelledby`，72 个静态 SVG 全部 `aria-hidden`，9 个内联提示区有 live region，焦点环浅/深对比度满足 ≥ 4.5:1 并有静态测试守护。
- **自动化门禁**：`npm run test:e2e` 40/40、`desktop.e2e` 1/1、`visual:check` 通过（103 张截图）、`lint` 0 error / 89 warning（低于 90 基线）、`deps:check` 0 环、`format:check` 通过；`npm test` 1,596 项中 1,572 通过 / 1 失败（既有后端计时敏感用例 B01 并行偶发，单条复跑通过）/ 23 跳过。

---

## 2. 审计范围与方法

| 项目 | 说明 |
| --- | --- |
| 代码范围 | `public/**`（62 个 JS 模块 + `index.html` + `styles.css` + SVG 等共 65 个静态文件）；`e2e/**`（40 条 UI E2E + Electron 真机 + 视觉脚本）；只读查看 `src/security.js`、`desktop/preload.cjs`、`desktop/main.js`、`src/registry.js` 作为安全与动态文案依据。 |
| 方法 | 逐文件静态扫描（HTML 注入点、内联事件、按钮类型、表单/控件标签、弹窗与页签语义、定时器、Blob URL、localStorage、fetch 调用点、错误文案、未使用导出）+ 逐路径人工复核（异步时序、在途锁、刷新代次、错误出口）+ 复核 Batch 1–7 的验证读数与本次门禁。 |
| 已知边界 | 未在真实屏幕阅读器（NVDA/VoiceOver）听读；200% 缩放以 720×450 等效视口截图覆盖，未用真实浏览器缩放引擎逐像素复核；OS 原生目录对话框仍为 IPC 桩 + 既有手工复核项；后端计时敏感用例 B01/T02 在并行全量测试下偶发失败（与前端无关）。 |

---

## 3. 自动化门禁与静态指标

### 3.1 门禁结果（Batch 7 结束时；本次审计期间代码未变）

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,596 项：1,572 通过 / 1 失败（`test/lifecycle.test.js` B01 kill_timeout，并行偶发；单条复跑通过）/ 23 跳过 |
| `npm run test:e2e` | 40/40 通过（耗时约 4.4 分钟） |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过（Electron 真机） |
| `npm run visual:check` | 通过：12 档尺寸（含 1920 / 1280×600 / 720×450 等效 200% / 390 / 360 / 320）+ 窄屏弹窗 + 加载态 + 长文本压力，共 103 张截图，无溢出 / 越界 / 遮罩问题 |
| `npm run lint` | 0 error / 89 warning（基线 90，未超）；其中 `public/**` 仅 20 warning（集中在复杂度与个别超长函数） |
| `npm run lint:strict` | 未通过（`max-warnings 0` 被存量 89 条阻断，属既定治理目标） |
| `npm run deps:check` | 0 环（249 modules / 852 dependencies） |
| `npm run format:check` | 通过 |

### 3.2 静态扫描关键指标

| 指标 | 读数 | 备注 |
| --- | --- | --- |
| `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `document.write` / `eval` / `new Function` | **0 处** | 仅 i18n 注释提到“不该有 innerHTML” |
| `index.html` 内联事件 `on*=` | **0 处** | 无 `style="..."` 内联样式；脚本仅 2 个外链（`/theme.js`、`/app.js`） |
| CSP / 安全响应头 | 存在（`src/security.js`） | `default-src 'self'`、`script-src 'self'`、`connect-src 'self'`、`frame-ancestors 'none'` 等 |
| 静态 `<button>` | 174 个；**15 个缺显式 `type`** | 均不在 `<form>` 内（当前无功能影响），见 C-06 |
| 动态创建的 `<button>` 缺 `.type` | 0 处 | 扫描 `createElement('button')` 附近 8 行 |
| `<dialog>` | 25 个，全部有 `aria-labelledby` | `.showModal(` 仅出现在 `public/app/dom.js` 的统一入口 `openSheet` |
| 装饰 SVG | 72 个，全部 `aria-hidden="true"` | 动态 `icon()` 生成的 SVG 原本已带 |
| 表单控件 | 114 个；7 个 radio 无 id | radio 均由包裹 `<label class="wiz-card">` 提供可访问名 |
| 内联提示 live region | 9 个 | 2 个 `role="alert"` + 7 个 `aria-live="polite"` |
| Token 处理 | 从 URL hash 读取后立即 `history.replaceState` 清除，存 `sessionStorage`（`try/catch`） | 不在 localStorage 长期驻留 |
| Blob URL 释放 | `createObjectURL` 3 处（materials、dom.saveBlob、shell 注释）均有对应 revoke 路径 | 材料预览随关闭/换份释放；下载统一延迟 1s 释放 |

---

## 4. 本次新发现（按严重度）

### C-01（P2）两条下载直连 `fetch` 未完全纳入统一请求层

- **位置**：
  - `public/app/controllers/artifacts.js:86-113`（`download`）
  - `public/app/controllers/audit.js:329-395`（`exportAudit`）
- **触发 / 证据**：
  - `artifacts.download` 直接 `fetch('/api/artifacts/:id/download', { headers, cache })`：没有 `AbortController`/超时；网络断开时不调用 `setConn(false)`（连接条不亮）；401 不会进入 `showBoot` 启动页；catch 里 `notify(error?.message || errorText(error), 'error')`，断网时 `TypeError` 的 `message` 为浏览器原生 `Failed to fetch`，在中文界面直接显示英文原生文案。按钮 `disabled` 要等这个请求返回/失败才恢复——本地服务卡死时会一直停用。
  - `audit.exportAudit` 自建了 120 秒超时与本地化错误 toast（Batch 3 已加固），但仍绕过共享响应处理：401 只弹「导出失败：…」而不回启动页；网络错误只提示「检查本地服务是否还在运行」但不切换连接状态。
  - 共享入口 `handleApiResponse` / `api` / `apiBlob`（`public/app.js`、`public/app/ui.js`）已经处理 401、超时、离线与本地化，这两处是残留旁路。
- **影响**：断网或服务卡死时产物下载按钮长期不可点、错误不可读；用户可能以为下载失败是文件问题；401 场景与全站行为不一致（其它请求都会回启动页）。
- **建议**：产物下载改走 `apiBlob`（或给它增加 `timeout` 选项）并复用 `handleApiResponse`；审计导出把 401/网络分支接入 `showBoot` / `setConn`，或给统一请求层增加 `blob/ndjson` 模式（保留自定义响应头读取）。
- **建议测试**：E2E `page.route` 让 `/api/artifacts/:id/download` 延迟超过超时 / 返回 401 / 离线，断言按钮恢复、提示本地化、启动页出现与连接条状态。

### C-02（P2）触发器「立即触发 / 测试」在途状态会被 15 秒刷新重置

- **位置**：`public/triggers-controller.js:222-247`（`fire`）、`:268-281`（`testTrigger`）；`public/triggers-view.js:237-248`（`updateActions`）；`public/triggers-controller.js:66-71`（刷新时 `keep-current` 分支调用 `view.updateActions()`）。
- **触发 / 证据**：
  - `fire` 只在开始时 `dom.fire.disabled = true`，没有 `state.firing` 状态位；`testTrigger` 同样只有 `dom.test.disabled = true`。
  - 任何一次 15 秒后台刷新（`loadTriggers` → 计划 `keep-current`）都会调用 `view.updateActions()`，而它只根据 `!has || state.dirty` 重算 `dom.fire.disabled` / `dom.test.disabled`，会在请求未返回时把按钮重新设为可点。
  - `fire` 的请求超时放宽到 120 秒；服务端慢或排队时，15 秒窗口足以出现第二次点击 → 第二个 `/fire` 请求（服务端有限流/去重时可能被拒，但前端已重复提交并产生两条冲突提示）；`testTrigger` 同理可重复打开测试结果。
  - 对比：`save` / `cancelLast` 已有 `state.saving` / `state.cancelPending` 并接入了 `updateActions`（Batch 3），`fire` / `testTrigger` 漏改。
- **建议**：增加 `state.firing` / `state.testing`，入口加守卫；`updateActions` 中与 `dirty` 一起锁定并挂 `aria-busy`；`finally` 清零后统一 `updateActions()`。补 E2E：让 `/fire` 延迟 >16 秒、用虚拟时钟推进 15 秒刷新，断言按钮仍禁用且只发一次请求。

### C-03（P2）项目共享「预检 / 建立共享」在途状态互相覆盖，可能重复建立共享

- **位置**：`public/app/controllers/projects.js:329-377`（`renderSharePreview` 第 376 行设置 `shareCreate.disabled = needsConfirmation`）、`:379-407`（`previewShare` 只禁用 `sharePreview`）、`:409-455`（`createShare` 只禁用 `shareCreate`）；服务端 `src/projects/shares.js` 的 `#createUnlocked` 未检查重复共享。
- **触发 / 证据**：
  1. 点「预检」→ 请求在飞（`sharePreview.disabled = true`，但 `shareCreate` 仍可点）；
  2. 立刻点「建立共享」→ `createShare` 把 `shareCreate.disabled = true` 并发起 POST；
  3. 预检响应先/后到达 → `renderSharePreview` 无条件把 `shareCreate.disabled` 改回 `false`（无敏感文件时），此时创建请求仍未返回，用户再次点击即可发出第二个 POST；服务端不拒重复，可能生成两条内容相同的共享授权（占用共享条数上限）。
  - 同类不一致：预检请求在飞期间用户可继续改路径输入，响应回来后展示的是旧路径的预检结果；虽然服务端创建时会再次做敏感文件校验，但界面警示与实际路径可能不一致。
- **建议**：引入统一的 `shareBusy`（或 `shareSeq`）覆盖预览与创建：任一请求在飞时两个按钮都禁用；`renderSharePreview` 完成后根据 `shareBusy` 合并状态而不是直接覆盖 `disabled`；路径/目标变化时清空旧预检结果。补 E2E：预检延迟 + 立即点击创建 + 预检先返回，断言创建按钮保持禁用且只发出一次 POST。

### C-04（P3）崩溃恢复加载把所有错误都当成「老服务端没有接口」静默隐藏

- **位置**：`public/app/controllers/run-view.js:776-792`（`loadRecovery` 的 `catch` 直接 `ui.recoveryBar.hidden = true; return;`）。
- **证据**：`/api/recovery` 的网络错误、超时、500 与老服务端 404 同等待遇：隐藏恢复条且不留下诊断；`shell.js:870` 外层的 `.catch(noteBackgroundError)` 永远收不到（内层 catch 已吞掉）。若启动瞬间本地服务短暂不可用，用户会错过「运行被中断、可以继续执行」的提示，且本轮不会重试。
- **建议**：只在 `error.code === 'not_found'`（或明确 404）时静默隐藏；其他错误保留当前状态并调用 `noteBackgroundError('恢复提示加载', error)`，可选在空闲历史刷新里顺带重试。

### C-05（P3）部分次要异步操作仍缺少在途保护或加载反馈

- **位置与现象**：
  - `public/app/controllers/run-actions.js:20`（`openResume` 请求 `resume-plan` 无按钮忙态，慢响应里可重复触发；多亏 `openSheet` 判重不会抛错，但会重复请求）；
  - `public/app/controllers/run-actions.js:104`（`saveAsTemplate` 在对话框关闭事件后异步 POST，期间无任何 loading 指示，慢或失败只能等最终 toast）；
  - `public/triggers-controller.js:289`（`remove`：确认后 DELETE 在飞期间删除按钮未禁用，再次点击会再弹一次确认并可能发第二个 DELETE，第二个通常 404 提示错误）；
  - `public/app/controllers/run-view.js:839`（`dropRecovery` 确认后 DELETE 无忙态，按钮仍可点）。
- **影响**：均不会丢数据，但慢网络下可产生重复请求或「点了没反应」的错觉；与 Batch 3 对 MCP 删除/共享撤销/审计导出加在途锁的标准不一致。
- **建议**：按 `runOnceWithBusy` 模式逐处补忙态与 `aria-busy`，或在统一按钮工具里登记；成本低，可随 C-01~C-03 一并处理。

### C-06（P3）15 个静态按钮没有显式 `type="button"`

- **位置**：`public/index.html` 中缺省 `type` 的按钮：`open-settings`(:185)、`hide-sidebar`(:195)、`refresh-harness`(:268)、`add-harness`(:278)、`show-sidebar`(:429)、`quality-btn`(:468)、`materials-btn`(:472)、`artifacts-btn`(:476)、`workspace-btn`(:480)、`board-btn`(:484)、`resume-btn`(:504)、`save-template-btn`(:508)、`branch-btn`(:512)、`export-btn`(:516)、`stop-btn`(:522)。
- **证据**：这些按钮目前都不在任何 `<form>` 内，且动态生成的按钮都显式设置了 `.type`，因此**当前没有实际 bug**（默认 `submit` 只在表单内生效）。
- **建议**：顺手补 `type="button"` 做防御性加固；或在 E2E 静态扫描里加入「表单外按钮也应有显式 type」的规则。

### C-07（P3）无障碍打磨项：缺少跳过导航链接、视图级 h1 不一致、人工复核待完成

- **现状与证据**：
  - `public/index.html` 有 `<aside>`、`<nav>`、`<main>` landmark（读屏可跳转），但没有「跳到主内容」skip link；纯键盘用户从页面顶部进入「工作流 / 触发器」视图时，需要先 Tab 穿过侧栏全部模式、Harness 复选、历史列表、项目选择等大量控件才能到达主区。
  - 页面只有一个 `h1#run-title`（在会话运行抬头内）；切到工作流 / 触发器视图后可见标题只有 `h2`（`#wf-title`、`#trg-title`），屏幕阅读器标题大纲在该视图缺少顶层 h1。其余弹窗标题层级（h2 + `aria-labelledby`）正确。
  - 真实屏幕阅读器播报（live region、表单 `aria-invalid`、统计页签切换）与真实浏览器 200% 缩放渲染仍为报告已记录的人工复核项。
- **建议**：加一个隐藏直到聚焦的 skip link（指向 `#stage`）；为工作流/触发器主标题改用视图级 `h1` 或给主区加 `aria-labelledby` 说明；交付前按 §3.3 清单做一次人工听读与真实缩放抽查。

### C-08（P3）维护性存量：lint 告警、热点复杂度、文件规模与 `ui.js` 职责

- **证据**：
  - `npm run lint` 共 89 warning（`public/**` 20 条），`lint:strict` 仍不能进 CI；前端侧最重的是：`renderRunOverview` 复杂度 54、`renderEnvSummary` 45、`renderHarnessDetail` 45、`syncChannel` 40、`setView` 35、`applyState` 31、`renderMcpClients` 33、`drawEdges` 35、`createNodeCard` 38、`computeStatus` 34、`bindEvents` 442 行、`renderTemplatePanel` 291 行等。
  - 关键文件行数：`index.html` 3,699、`styles.css` 6,578、`i18n.js` 1,802（清理死键后从 1,878 降下来）、`run-view.js` 957、`settings.js` 963、`harnesses.js` 875、`ui.js` 697。
  - `ui.js` 虽已在头部补了职责约束注释，但仍同时承担：DOM 引用表、统一响应处理、在途按钮锁、目录选择、工作区表单校验、运行「更多」菜单六类职责；属于 `STATIC_FILES` 白名单下的现实妥协，后续扩白名单后建议拆出 `app/http.js` 与 `app/shell-helpers.js`。
  - 死导出候选项（仅本文件使用、测试也未引用）：`public/workflow-model.js#wouldCycle`、`public/workflows/inspector.js#renderNodePanel`、`public/app/ui.js#canPickDirectory` / `syncWorkspaceValidity`（后两者作为同文件内部助手保留可理解；前两者可后续确认）。
- **建议**：不启动大范围重构（本阶段收益低、回归风险高）；把「新改动不得新增 lint warning」作为约定；若要继续治理，优先拆 `run-view` 的概况渲染与 `settings` 的 MCP 区，以及 `ui.js` 的两个网络/壳层 helper，配纯函数单测。

### C-09（P3）E2E 行为覆盖仍有几处缺口

- **现状**：40 条 UI E2E 覆盖了工作流画布/预演/轮询、触发器测试/保存/刷新竞态、MCP 编辑/删除、任务/时间线、首次向导、三个面板、流式输出、桌面桥、弹窗约定、输入区、信息架构、无障碍扫描、以及 Batch 1–6 新增的可靠性/产品/无障碍用例。
- **缺口（无行为级 E2E，或仅被菜单存在性/可访问名扫描间接覆盖）**：
  - 崩溃恢复条（`recovery-apply` / `recovery-drop`）——测试文件中 0 处引用；
  - 更新检查/应用（`check-update` / `apply-update`）——0 处引用；
  - Harness 详情保存、密钥保存/清除（`hd-save` 等）——0 处引用；
  - 运行「续跑 / 分支」确认到成功的新运行锁定路径（`resume-btn` / `branch-btn` 仅出现在菜单存在性探针，非行为用例）；
  - 质量检查弹窗（`quality-btn` 仅存在性探针）。
- **建议**：按风险补 4–5 条行为用例（恢复条优先：已有真实 `/api/recovery` 契约；更新接口可 `page.route` 注入返回）。每条控制在 100 行内，沿用现有 `minimalCore` / `page.route` 设施。

### C-10（P3）动态 i18n 边界与自动化覆盖缺口

- **现状**：
  - 静态测试守卫两条投递路径（HTML `data-i18n*` + JS `t('字面量')`）且检查 EN 表无重复键；Batch 7 清理了 53 条在全部代码语料中不出现的死键，保留了 69 条在 `src/`、测试或 `e2e/` 中命中的动态候选。
  - 但 `t(variable)` 的动态路径（`t(mode.name)`、`t(mode.hint)`、`t(harness.missingHint)`、`t(meta.error)`、`t(item.label)`、`t(AUDIT_EVENT_TEXT[...])` 等）没有反向测试保证每个服务端下发的值都在 EN 表里；`src/registry.js#materialize` 生成的 `missingHint` 含实际路径（`没有在这些位置找到安装：…`），英文模式下会回落中文——属于审计已记录的「服务端带路径/数字插值句」已知边界，但仍会出现在英文界面。
  - 抽查确认模式名称/说明、Harness 说明与认证提示等静态动态键（69 条候选中大部分）都在 EN 表内。
- **建议**：服务端对带插值的提示改为返回稳定 `code` + 参数，由前端模板翻译（与 `error-i18n` 的 code 方案统一）；短期可在 `test/i18n.test.js` 加一条「registry 模式/hint 与 harness note 必在 EN 表」的固定清单断言，避免再次遗漏。

---

## 5. 已核验的良好实践与闭环项

- **Batch 1–7 全部闭环**：R2-01~R2-38 按 §13 计划全部完成；执行记录见 `frontend-reliability-audit-2026-12-15.md` §14–20。
- **安全**：
  - 服务端安全响应头齐全（CSP `default-src 'self'` / `script-src 'self'` / `frame-ancestors 'none'`、nosniff、DENY、COOP/CORP、Permissions-Policy、no-store）；
  - `public/**` 无 `innerHTML`/`eval`/`new Function`/内联事件/内联样式，动态文本一律 `textContent`；
  - 令牌只从 URL hash 读取一次并立即清除 hash，存 `sessionStorage`；
  - Electron：`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`，preload 只暴露窗口动作、`ready`、`pickDirectory` 与 `onMaximizedChange`，不暴露 `ipcRenderer`；`pickDirectory` 只调系统目录选择框；
  - 依赖精简约（生产依赖 0，仅 devDependencies 7 个）。
- **可靠性**：
  - 统一请求层 `api` / `apiBlob` / `handleApiResponse`（超时、离线、401、错误 code 本地化、非 JSON 兜底）；
  - 关键写操作与列表加载均有在途锁或序号：工作流保存/运行/预演、触发器保存/取消/刷新排队、材料/产物/统计审计/共享浏览/MCP 列表、审计导出、MCP 删除、共享撤销、工作空间刷新/冻结、项目保存/归档、上传并发占位、发送/续跑/分支；
  - 运行侧单活跃语义与活动运行认领、轮询失败退避、`resetRenderCaches` 修复重开运行空白任务；
  - 弹窗统一 `openSheet` 判重，`.showModal(` 仅存在于 `app/dom.js`；下载统一 `saveBlob` 延时释放。
- **无障碍基础**：25 弹窗全部 `aria-labelledby`；72 SVG 全部 `aria-hidden`；9 个提示区 live region；关键控件 `aria-describedby` + `aria-invalid` 联动；菜单/页签方向键与焦点恢复；历史/任务/触发器列表指纹跳过重建并恢复焦点；焦点环浅/深对比度静态断言 ≥ 4.5:1（浅 5.57:1，深 8.30–10.84:1）。
- **响应式**：12 档尺寸矩阵 + 320/360/390 窄屏 + 560/320 工作流/触发器/设置/帮助/工作区/项目弹窗 + 加载态 + 超长文本压力，`visual:check` 无溢出/越界/遮罩；`prefers-reduced-motion` 有专门规则。
- **测试**：1,596 项单测（含纯函数前端模块与静态 UI/i18n/无障碍守护）、40 条 UI E2E、1 条 Electron 真机用例、103 张视觉截图；E2E 覆盖 13× 序号竞态/失败注入/虚拟时钟超时/键盘方向键/焦点保持等场景。

---

## 6. 建议后续动作（按优先级）

| 优先级 | 动作 | 对应 | 说明 |
| --- | --- | --- | --- |
| P2 · 建议本阶段修 | 产物下载改走 `apiBlob`/超时，两处下载补 401 与 `setConn`，`localizeApiError` 覆盖网络错误 | C-01 | 改动小，直接统一行为；配 1 条 `page.route` E2E |
| P2 · 建议本阶段修 | 触发器 `firing` / `testing` 状态位并入 `updateActions` 与入口守卫 | C-02 | 与 Batch 3 的 `cancelPending` 同模式；虚拟时钟 E2E 断言按钮不复位 |
| P2 · 建议本阶段修 | 共享预检/创建合并 `shareBusy` 并清空过期预检 | C-03 | 防止重复授权记录；补并发 E2E |
| P3 · 可顺手 | 15 个按钮补 `type="button"`；skip link；工作流/触发器视图级 h1 | C-06 / C-07 | 均为低风险 HTML 调整 + 静态校验 |
| P3 · 排期 | 恢复加载区分 404 与其它错误；次要操作补忙态/反馈 | C-04 / C-05 | 14 号后按迭代节奏处理 |
| P3 · 排期 | 补恢复条/更新/Harness 保存/续跑分支/质量弹窗 E2E；加动态 i18n 固定清单断言 | C-09 / C-10 | 优先恢复条与更新检查 |
| P3 · 观察 | 存量复杂度/文件长度治理；`ui.js` 拆分留待白名单扩展 | C-08 | 不建议本阶段大重构；守住「不新增 warning」 |

### 交付前人工复核清单（未自动化）

1. 用 NVDA 或 VoiceOver 走一遍：统计/审计页签方向键切换、表单错误播报（`settings-note` / `project-hint` / `add-note` / `hd-note` / `ws-note`）、历史/任务列表焦点保持、菜单方向键。
2. 真实浏览器 200% 页面缩放抽查会话/工作流/设置界面（自动化仅以 720×450 等效视口截图覆盖横向溢出）。
3. 操作系统原生目录选择对话框：取消、连续点两个选择按钮、最大化/还原、语言切换后 reload 与桌面桥重绑定（`e2e/desktop.e2e.mjs` 已覆盖 IPC 契约）。
4. 并行全量测试偶发的后端计时用例（B01 kill_timeout / T02 超时取消）与前端无关；若进 CI 建议按文件分片或提高计时容差（属服务端测试范畴）。

---

## 7. 报告与证据索引

- 第一轮产品级审计：`docs/architecture/frontend-audit-2026-12-15.md`
- 第二轮可靠性审计（含 R2-01~R2-38 全字段）：`docs/architecture/frontend-reliability-audit-2026-12-15.md`（Batch 1–7 执行记录见 §14–20）
- 第一轮交付记录：`docs/architecture/frontend-delivery-2026-12-15.md`
- Batch 5 前后截图：`docs/architecture/batch5-shots/`
- 自动化测试：`test/`（1,596 项）、`e2e/ui.e2e.mjs`（40 条）、`e2e/desktop.e2e.mjs`、`e2e/visual.mjs`
- 本次审计为只读：仅新增本文件；审计期间工作树代码未再变动。


---

## 8. 修复记录（2026-12-16，C-01 ~ C-07）

范围：按 §6 优先级修复 C-01 / C-02 / C-03 三项 P2，并顺手完成 C-04 / C-05 / C-06 / C-07 四项低风险 P3。改动仍只在工作树，未提交、未推送、未升版本；未触碰 `src/**`、`bin/**`、`scripts/**`、`desktop/**`、`package.json`、`CHANGELOG.md`，没有新增 `public/**` 文件。

### 8.1 修复对照

| 编号 | 状态 | 改动 |
| --- | --- | --- |
| C-01 | 已完成 | `public/app/ui.js#responseError` 给错误对象补 `status`（保留既有 `code` / `serverMessage`）。`artifacts.js#download`：保留模块内 `fetch`（`src/network.js` 的 P-312 登记表要求该模块是真实请求点，本轮不能改 `src/**`），但改为 120 秒 `AbortController` 超时 + 共享 `handleApiResponse`（401 回启动页、离线 `setConn(false)` 亮连接条、错误按 code 本地化）+ 按钮 `aria-busy` + 预览代次校验，结束后恢复按钮；不再出现原生 `Failed to fetch`。`audit.js#exportAudit`：同样接入 `handleApiResponse`（`http` 注入 `showBoot`/`setConn`），401 回启动页、断网亮连接条并给出本地化的「导出失败：连不上本地服务…」，保留自定义响应头读取与 120 秒超时。 |
| C-02 | 已完成 | `triggers.js#createInitialState` 增加 `firing` / `testing` / `removing`；`triggers-view.js#updateActions` 把三者并入按钮禁用并挂 `aria-busy`，15 秒后台刷新重算也保持锁定；`triggers-controller.js` 的 `fire` / `testTrigger` 入口判重并在保存前动作前就置忙（失败/提前返回由 `finally` 复位），`saveBeforeAction` 不再绕过锁。 |
| C-03 | 已完成 | `projects.js` 增加 `sharePreviewSeq` / `sharePreviewPending` / `shareCreatePending` / `shareHasTargets` 与 `syncShareButtons`：预检或创建任一在途时两个按钮都禁用，忙的那个标 `aria-busy`；`renderSharePreview` 不再直接改写创建按钮，统一由 `syncShareButtons` 按「忙 / 无目标 / 需敏感确认」合成；预检带代次与目标/路径快照校验，路径输入或目标变化时 `clearSharePreview` 作废旧预检并即时清屏，旧响应不会盖回界面。 |
| C-04 | 已完成 | `run-view.js#loadRecovery` 只在 `error.status === 404`（或 `code === 'not_found'`）时静默隐藏；其它失败（断网、超时、500）保留恢复条现状并调用 `noteBackgroundError('恢复提示加载', error)` 留下诊断。 |
| C-05 | 已完成 | `ui.js` 导出 `setButtonsBusy`；`run-view.js` 的恢复「继续 / 忽略」共用 `recoveryBusy`，在途时两个按钮禁用 + `aria-busy`，重复点击在确认前/后均被挡住；`run-actions.js` 控制器改为持有私有 `resumeOpening` / `templateSaving`，`openResume` 在请求 `resume-plan` 期间锁 `#resume-btn` 并标 `aria-busy`，`saveAsTemplate` 判重并在请求期间标 `#save-template-btn`；触发器的删除锁见 C-02 的 `removing`。 |
| C-06 | 已完成 | `index.html` 15 个原本缺省的静态按钮（`open-settings`、`hide-sidebar`、`refresh-harness`、`add-harness`、`show-sidebar`、`quality-btn`、`materials-btn`、`artifacts-btn`、`workspace-btn`、`board-btn`、`resume-btn`、`save-template-btn`、`branch-btn`、`export-btn`、`stop-btn`）全部补 `type="button"`。 |
| C-07 | 已完成 | `index.html`：在 `#window` 内、侧栏之前加入 `<a class="skip-link" href="#stage" data-i18n="跳到主内容">`，`#stage` 加 `tabindex="-1"`，`#wf-title` 与 `#trg-title` 由 `h2` 改为视图级 `h1`；`styles.css` 新增 `.skip-link`（聚焦滑入、焦点环用 `--focus-ring`）与 `.stage:focus { outline: none }`，并把 `.sheet-head h2` / `.trg-head-text h2` 规则扩到 `h1`；`i18n.js` 补「跳到主内容」英文映射。 |

### 8.2 测试补充

- `test/ui-static.test.js` 新增「C07 UI 静态：有跳到主内容入口、视图标题为 h1、静态按钮都有显式 type（C-06 / C-07）」：断言 skip link 与 `data-i18n`、`#stage` 的 `tabindex="-1"`、三个视图标题 `#run-title` / `#wf-title` / `#trg-title` 均为 `h1`、静态按钮全部显式 `type`。单测总数 1,596 → 1,597。
- E2E 新增第 41–45 条：
  41. 产物下载：服务端 500 时按钮禁用 + `aria-busy` + 本地化错误 + 恢复；断网给出「连不上本地服务」并亮连接条；401 回启动页且按钮恢复（C-01）。
  42. 审计导出：断网亮连接条与本地化提示、401 回启动页（C-01）。
  43. 触发器：`fire` / `test` 在途时用虚拟时钟推进 15 秒触发后台刷新，按钮保持禁用 + `aria-busy` 且不重复发起；删除在途禁用并只发一次 DELETE（C-02 / C-05）。
  44. 项目共享：预检在途时预检与创建同时禁用、改路径作废旧预检且旧响应不显示、二次预检成功展示、创建在途时两按钮同锁并只发一次 POST（C-03）。
  45. 恢复条：`/api/recovery` 500 时在控制台留下「恢复提示加载失败」诊断、恢复后重载出现恢复条；忽略在途时继续/忽略两个按钮同锁 + `aria-busy`，重复点击不再发 DELETE（C-04 / C-05）。

### 8.3 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,597 项：**1,574 通过 / 0 失败 / 23 跳过** |
| `npm run test:e2e` | **45/45 通过** |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过（Electron 真机） |
| `npm run visual:check` | 通过（103 张截图，无溢出/越界/遮罩） |
| `npm run lint` | 0 error / 89 warning（低于 90 条基线，无新增） |
| `npm run deps:check` / `format:check` | 0 环（249 modules / 852 dependencies）/ 通过 |

### 8.4 仍留在后续的项

- C-08（存量 lint 告警 / 复杂度热点 / 文件规模、`ui.js` 拆分）：按审计建议不在本阶段做大规模重构，继续守住「不新增 warning」。
- C-09（E2E 行为覆盖）：恢复条与其动作已在本轮补上行为用例；更新检查/应用、Harness 详情与密钥保存/清除、续跑/分支成功路径、质量弹窗仍缺行为级 E2E。
- C-10（动态 i18n 边界）：服务端带路径/数字插值的提示（如 `missingHint`）英文模式仍可能回落中文，需服务端返回稳定 code + 参数后由前端模板翻译；本轮未动 `src/**`。


---

## 9. C-08 / C-09 修复记录（2026-12-16）

范围：C-08（前端维护性治理）与 C-09（行为 E2E 缺口）。改动仍只在工作树，未提交、未推送、未升版本；未触碰 `src/**`、`bin/**`、`scripts/**`、`desktop/**`、`package.json`、`CHANGELOG.md`，没有新增 `public/**` 文件。

### 9.1 C-08 维护性治理

| 项目 | 结果 | 改动 |
| --- | --- | --- |
| `public/**` lint 告警 | **20 → 0** | `npx eslint public` 已无任何 error/warning；全仓 `npm run lint` 从 89 条降到 **69 条**，剩余全部位于 `src/`（40 文件）、`bin/`（1）、`test/` 后端测试（4）、`e2e/`（1 文件内 3 条），不在本轮前端范围内。 |
| 运行视图拆分（审计建议优先项） | 已完成 | `run-view.js`：`updateHeader` 拆出 `hasQualityIssue` / `headerSummaryParts` / `syncHeaderProject`；`renderRunOverview` 拆出 `renderOverviewState` / `renderOverviewCounts` / `renderOverviewProgress` / `renderOverviewNotes` / `renderOverviewProblem`。`run-views.js`：`buildTaskRows` 拆出 `firstOf` / `taskRow` / `stepRow`；新增并导出纯函数 `overviewStats(counts)`、`overviewBuckets(counts)` 与文案键表 `OVERVIEW_KIND_TEXT`，概况分桶计算与 DOM 渲染分离。 |
| 设置页 MCP 区拆分（审计建议优先项） | 已完成 | `settings.js#renderMcpClients` 拆出 `enabledMcpActions` / `builtinMcpRow` / `mcpClientDetailText` / `mcpClientRow`，主函数只负责组装列表。 |
| `ui.js` 职责收紧（审计建议项） | 已完成（白名单内） | 因不能改 `src/server.js#STATIC_FILES` 新增模块，迁移到既有白名单模块：`handleApiResponse` / `responseError` → `public/error-i18n.js`（统一响应与错误本地化同处）；`setButtonsBusy` / `runOnceWithBusy` / `canPickDirectory` / `pickDirectory` → `public/app/dom.js`；同步更新 `app.js`、`composer.js`、`artifacts.js`、`audit.js`、`settings.js`、`projects.js`、`onboarding.js`、`run-view.js` 的导入与 `ui.js` 头部职责说明。`ui.js` 现在只保留 DOM 引用表、`syncRunProjectNote` / `pathLines` / 工作区表单与目录选择绑定、`setUpdateNote` 与运行「更多」菜单键盘。 |
| 其余复杂度/长度告警 | 已清零 | `channels.js` 拆 `syncChannel` 元信息/时长/占位/报错/滚底；`composer.js` 拆 `renderEnvSummary` 隔离/网络/预算/提醒/事实构造；`harnesses.js` 拆 `renderHarnessDetail` 状态/启动字段/模型/接口地址/转译提示；`onboarding.js` 拆 `finishOnboarding`（目录合并、设置补丁、样例应用、完成提示）；`session-list.js` 拆 `applyState` 集合/项目/运行时/CWD/默认勾选；`shell.js` 拆 `setView`（未保存确认、视图外壳、进入视图动作）并把 444 行的 `bindEvents` 拆为 5 个事件绑定函数（`createSessionControllers` / `createViewControllers` / `bindNavigationEvents` / `bindInteractionEvents` / `bindGlobalEvents`），合并顶部模块变量声明；`workflow-model.js` 拆 `nodesFromTemplate` → `taskFromTemplate` /`templateJoin` 等与 `connect` → `connectBlockedError`；`edges.js` 拆 `edgeClassName` / `appendEdgeLabel` / `drawNodeEdges` / `appendGuides` / `appendConnecting`；`footer-state.js` 拆 `runFooterStatus` / `mappedTaskIds` / `rerunIsHidden` / `locateIsHidden`；`node-card.js` 拆头部/元信息/端口/模板与汇合文案；`status.js` 拆 `verifyState` / `conditionState` / `defaultState`；`template-panel.js` 拆基础字段/执行默认值/参数行/参数区；`triggers-wizard.js` 把类型读取、工作流下拉、摘要行与建议名移到模块级 helper；`i18n.js` 以文件级注释显式豁免 `max-lines`（词表是单文件数据字典，否则无法用静态测试保证中英文键一一对应）。 |
| 死导出清理 | 已完成 | `workflow-model.js#wouldCycle`、`workflows/inspector.js#renderNodePanel`、`ui.js#syncWorkspaceValidity` 改为模块内部函数；`canPickDirectory` 随目录选择迁移到 `app/dom.js` 并仍被 `ui.js#bindWorkspacePicker` 使用（不再是死导出）。 |
| 纯函数单测 | 已补充 | `test/run-views.test.js` 新增「UI-04 概况统计与堆叠段：只输出非零项、顺序固定、总数恒在」，覆盖 `overviewStats` / `overviewBuckets` 与 `OVERVIEW_KIND_TEXT` 完整性；单测总数 1,597 → **1,598**。 |

### 9.2 C-09 行为 E2E 补齐

| 审计缺口 | 新增用例（`e2e/ui.e2e.mjs`） | 覆盖行为 |
| --- | --- | --- |
| 更新检查/应用 | 第 46 条「更新——检查更新显示新版本，应用更新在途禁用并给出重启提示」 | 设置页点「检查更新」→ 路由注入 `{hasUpdate, latest}` 显示新版本与「更新到 1.2.0」；点应用后两按钮在途禁用、`#update-note` 显示下载中，完成后显示已更新版本并弹出重启提示。 |
| Harness 详情保存、密钥保存/清除 | 第 47 条「Harness 详情保存覆盖项，环境变量密钥可保存与清除」 | 打开详情（展开高级选项）→ 改启动命令/超时 → `PATCH /api/harnesses/:id` 断言请求体（command/args/timeoutMs/promptTransport）并见「已保存。」；env 型凭据输入保存 → `PATCH /api/secrets` 断言键值、状态变「已配置」；清除 → 再断言空值、状态回「未配置」、清除按钮消失。 |
| 续跑成功路径 | 第 48 条「续跑先取方案，确认后在途禁用并认领新运行」 | 更多菜单点续跑 → `GET resume-plan` 在途禁用入口并标 `aria-busy` → 对话框显示方案摘要 → 确认时 `POST resume` 在途禁用按钮 → 成功关闭弹窗、提示「已开始续跑」、停止按钮出现且发送按钮锁定（新运行被认领）。 |
| 分支成功路径 | 第 49 条「分支可改指令与模式，创建在途禁用并认领新运行」 | 分支弹窗预填原指令；改指令（含首尾空白）并选模式 → `POST branch` 在途禁用 → 请求体为 trim 后指令与所选模式 → 成功关闭弹窗、提示「已创建分支」、停止按钮出现且发送按钮锁定。 |
| 质量检查弹窗 | 第 50 条「质量弹窗列出规则原因与模型评审分数」 | 带 `quality.verdict='defective'`、两条原因与模型评审分数 72 分的运行：抬头显示「质量：有问题」、入口可见；弹窗副标题为「规则检查发现需要修正的问题」，正文列出两条原因与「模型评审：需要留意，72 分」，完成后关闭。 |
| 崩溃恢复条 `recovery-apply` | 第 51 条「恢复条确认后继续运行，在途禁用并在成功后打开恢复的运行」 | 恢复条展示需确认的恢复项 → 点继续弹确认框（消息含 runId）→ 确认后 `POST /api/recovery/:id` 请求体带 `force:true` 与原因、继续/忽略两个按钮在途禁用 → 成功后恢复条隐藏、提示「已恢复为运行 run_recnew1。」、自动打开恢复出的运行（标题更新）且按钮恢复可用。`recovery-drop` 已在第 45 条覆盖。 |

### 9.3 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,598 项：1,573 通过 / 2 失败 / 23 跳过；2 条失败均为既有后端计时敏感用例（`test/lifecycle.test.js` B01、`test/runner.test.js` T02），并行全量下偶发；单独复跑均通过（`runner.test.js` 34/34） |
| `npm run test:e2e` | **51/51 通过** |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过（Electron 真机） |
| `npm run visual:check` | 通过（103 张截图，无溢出/越界/遮罩） |
| `npm run lint` | 0 error / **69 warning**（较修复前 89 降 20；`public/**` 0 条，剩余在 `src/`、`bin/`、`test/` 后端测试与 `e2e/` 单文件） |
| `npm run deps:check` / `format:check` | 0 环（249 modules / 853 dependencies）/ 通过 |

### 9.4 收尾说明

- 综合审计 §4 列出的 C-01 ~ C-10 至此全部有明确处置：C-01~C-07 在 §8 修复，C-08/C-09 在本节完成；C-10（服务端带插值文案的英文回退边界）仍按原结论留待允许修改服务端时以稳定 code + 参数方案处理。
- `public/**` 的 lint 告警已清零，后续可约定「前端改动不新增任何 lint warning」；`lint:strict` 仍会被 `src/` 等存量 69 条阻断，需要后端治理批次或调整门禁范围。
- `e2e/ui.e2e.mjs` 为单文件 51 条用例（文件级 `max-lines` 告警与两条早期超长用例的函数行数告警仍在）；若后续继续扩充，建议按主题拆分到多个 E2E 文件，并能顺带消除这 3 条告警。

---

## 10. C-10 修复记录（2026-12-16）

范围：落实 §4 C-10 的两条建议——服务端插值提示改为稳定 `code` + 参数、补服务端动态词表的英文反向覆盖与静态扫描缺口。§9.4 中「留待允许修改服务端时处理」的 C-10 在本节完成；本轮按用户要求首次改动 `src/**`，仍只在工作树，未提交、未推送、未升版本，没有新增 `public/**` 文件。

### 10.1 服务端 code + 参数

| 项目 | 改动 |
| --- | --- |
| `missingHint`（带安装根路径） | `src/registry.js#materialize` 未命中安装时额外产出 `missingCode: 'harness_install_missing'` 与 `missingRoots`（根目录数组）；`missingHint` 中文整句保留兼容。`src/server.js#publicHarness` 把两个字段透传到 `/api/state`。 |
| 统计来源说明（带数字/降级原因） | `src/store.js#historyRuns` 增加 `reasonCode`（`history_read_failed` / `history_index_unsupported` / `history_records_missing` / `history_records_skipped`）与 `reasonParams`（`missing` / `skipped`）；`src/routes/stats.js` 透传到 `coverage`；`src/stats.js#describeSource` 产出 `source.code`（`stats_source_coverage` / `stats_source_degraded`）与 `source.params`；原 `source.note` 中文整句保留给 CLI/旧客户端。 |
| 能力检测错误文本 | `src/capabilities.js` 新增唯一来源常量 `PROBE_ERRORS`（未检测到安装 / 没有可执行的命令 / 入口尚未定位，先完成安装检测 / 帮助信息为空）；`src/registry.js#readHelpAsync` 与 `src/config.js#probeHarnessCapabilities` 改引用常量。 |

### 10.2 前端展示与词表

| 项目 | 改动 |
| --- | --- |
| 结构化拼句 | `public/app/format.js` 新增导出 `missingHintText(harness)`（按 `getLocale()` 选 `、` / `, ` 分隔根目录，套 `t('没有在这些位置找到安装：{roots}')`；旧服务端回退 `missingHint`）与 `statsSourceText(stats)`（按 `source.code/params` 套完整来源句；降级原因按 `reasonCode` 转当前语言；无 code 回退旧 `数据来源：{note}`）。`harnesses.js#renderHarnessStatus` 与 `audit.js` 的统计来源行改为调用它们。 |
| 补齐英文映射 | `public/i18n.js` 补 12 条能力说明（`CAPABILITIES.hint`）、3 条能力标签（可发现模型清单 / 图片输入 / 并发会话隔离）、4 条检测错误、dsh 认证提示、安装缺失模板、2 条统计来源模板与 5 条降级原因（索引格式无法识别 / 有 {missing} 条记录文件丢失 / 跳过 {skipped} 条损坏记录 / 历史记录读取失败 / 读取失败）。 |

### 10.3 自动化覆盖

- `test/i18n.test.js`：静态扫描改为**递归** `public/**`（此前只扫 `public/` 根目录，漏掉 `public/app/controllers/**`）；支持 Prettier 拆行与行尾注释；新增 3 条测试——服务端 `MODES` / `PRESETS` / `CAPABILITIES` / `PROBE_ERRORS` 反向查 EN 表、`AUDIT_EVENT_TEXT` 值查 EN 表、`missingHintText` / `statsSourceText` 中英文拼句断言。单测总数 1,598 → **1,601**。
- `test/registry.test.js`：未安装用例断言 `missingCode` / `missingRoots`，且仍保留 `missingHint`。
- `test/c03.test.js`：统计来源断言 `source.code` / `source.params` 与降级 `reasonCode`。

### 10.4 验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | 1,601 项：1,576 通过 / 2 失败 / 23 跳过；2 条失败仍为既有后端计时偶发（`lifecycle.test.js` B01、`runner.test.js` T02），单独复跑 41/41 通过 |
| `npm run test:e2e` | 51/51 通过 |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过 |
| `npm run visual:check` | 通过（无溢出/越界/遮罩） |
| `npm run lint` | 0 error / 69 warning（与上轮持平，`public/**` 0 条；`src/store.js#historyRuns` 既有复杂度告警 27 → 33，未新增告警条目） |
| `npm run deps:check` / `format:check` | 0 环（249 modules / 856 dependencies）/ 通过 |

### 10.5 仍属已知边界的项

- `run.note`、`harness.authDetail`、沙箱/触发器跳过原因等服务端自由文本仍会按原样出现在英文界面（它们不是 `t(variable)` 词表键，也不属于本轮两条插值提示）；若后续全面英文化，需要按本节的 code + 参数模式逐项迁移。
