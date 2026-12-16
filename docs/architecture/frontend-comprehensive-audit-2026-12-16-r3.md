# 前端综合审计报告（第三轮，只读）

- 日期：2026-12-16
- 范围：`public/**`（HTML / CSS / 全部前端模块）、`e2e/ui.e2e.mjs`、`e2e/desktop.e2e.mjs`、以及前端依赖的服务端投影/文案路径（`src/store/public-shape.js`、`src/orchestrator*.js`、`src/recovery.js`、`src/triggers/*`、`src/task-graph/quality.js`、`src/materials.js`、`src/audit/from-store.js`）。
- 基线：在第一轮 `frontend-comprehensive-audit-2026-12-16.md`（C-01~C-10）、第二轮 `frontend-comprehensive-audit-2026-12-16-r2.md`（A-01~A-10 与 §9 A-10 收尾）都已落地的工作树上复核。
- 性质：**只读审计**，本轮没有修改任何代码、测试或样式；工作树中的改动仍未提交、未推送、未升版本。
- 上一轮：`docs/architecture/frontend-comprehensive-audit-2026-12-16-r2.md`（本文件不替代 r2，只在其后独立复核）。

## 1. 总体结论

- **没有 P0、P1 问题**；第二轮 A-01 ~ A-10 与 §9 的 A-10 收尾项全部验证关闭，能找到对应测试或代码闭环。
- 本轮新发现 **2 项 P2、5 项 P3**：全部集中在「英文界面仍会显示中文」或「中文服务端文本在英文界面被省略/未本地化」的残余面，以及时间线事件的内部 code 直接展示。没有发现新的安全、竞态或数据破坏问题。
- 前两轮涉及的安全底线保持：`public/**` 无 `innerHTML` / `outerHTML` / `eval` / `new Function` / 内联事件；`.showModal(` 只在 `public/app/dom.js`；HTML 静态 dialog 均有可访问名、按钮全部带 `type`。

## 2. 已验证关闭的前序项

| 编号 | 复核结论 | 本轮复核依据 |
| --- | --- | --- |
| A-01 | 关闭 | `workflow-model.js` 连线/校验消息生成时 `t(模板,参数)`；`test/i18n.test.js` 工作流生成句无中文用例通过（13 组校验场景 + 7×7 节点连线穷举） |
| A-02 | 关闭 | `run-actions.js#openResume` 返回后校验 `state.run?.id === runId`；E2E 第 52 条通过 |
| A-03 | 关闭 | `error-i18n.js` 对 `code='http'` 保留本地化状态句；`test/error-i18n.test.js` 502 中英文用例通过 |
| A-04 | 关闭 | skip link `id="skip-link"`、`#view-workflows` / `#view-triggers` `tabindex="-1"`、`applyViewChrome` 同步 `href`；E2E 第 54 条通过 |
| A-05 | 关闭 | `runtime.js#askParams` 动态弹窗 `aria-labelledby="wf-param-title"`；E2E 第 54 条真实打开参数弹窗验证 |
| A-06 | 关闭 | `inspector.js` 页签 roving tabindex / `tabpanel` / 方向键 + Home/End 并在重绘后重新聚焦；E2E 第 54 条通过 |
| A-07 | 关闭 | `workspace.js#load(ctx,{force})` 与按序号释放忙态；E2E 第 53 条通过 |
| A-08 | 关闭 | `export.js` 的 `exportSeq` 与重开重置按钮；E2E 第 53 条通过 |
| A-09 | 关闭 | `editor-state.js` 的 `deletingTemplate` / `exampleCreating` 与按钮禁用 + `aria-busy`；E2E 第 55 条通过 |
| A-10 | 关闭 | `i18n.js` 补齐材料/失败/凭据/跳过/静态运行说明；`format.js#serverNoteText` 不裸露中文；凭据冲突 `authDetailKeys` 拼句；触发器 skip `reasonCode/reasonParams` 透传 |
| A-10 收尾（r2 §9） | 关闭 | `run.noteParts` 全链路（存储清洗 → `publicRun` → 前端 `runNoteText`）；预算/依赖/汇总/图事件/策略/分支/续跑/恢复各生成点带 code+params；触发器 `lastReasonCode/lastSkipCode` 与 `triggerReasonText` / `skipDetailText`；单测 1,609 项 0 失败、E2E 55/55 通过 |

## 3. 本轮新发现

| 编号 | 级别 | 问题 | 证据 |
| --- | --- | --- | --- |
| B-01 | P2 | 英文界面「质量检查」弹窗仍整块显示服务端中文规则明细 | `src/task-graph/quality.js` 生成的 `reasons[]` 全是中文拼接句（如 `有 N 个任务失败：…`、`有 N 个任务因上游失败未执行`、`期望产出…` 等）；`public/app/controllers/run-view.js:287-293` 直接 `list.append(elem('li', null, line))`，没有 `t()` / code 映射 |
| B-02 | P2 | 英文界面续跑弹窗与不可续跑提示仍显示中文 `plan.summary` | `src/task-graph/resume.js:459` `describeResume()` 返回中文整句；`src/orchestrator.js:454-461` `resumePlanOf()` 再拼中文的「N 个历史成果文件已不存在…」；`public/app/controllers/run-actions.js:44,48` 直接把 `plan.summary` 写进 `notify()` 与 `ui.resumeSummary.textContent`。同一句话在新运行 `run.note` 里已能按 `resume_reused` 英文拼出，说明只是这个弹窗路径没接上 |
| B-03 | P3 | 英文界面触发器「测试」对话框的检查项 label / detail 是服务端中文 | `src/triggers/manager.js:456` 起的 `add(level,label,detail)` 全是中文文案（`权限与模板`、`监听路径`、`沙箱`、`webhook 口令`、`最近一次事件` 及含数字的 detail）；`public/trigger-test-view.js:17,19` 直接输出 `check.label` / `check.detail` |
| B-04 | P3 | 英文界面触发器运行失败时「原因」整行消失（原因被省略） | `src/triggers/manager.js:602-609`（`#watchOutcome`，重启对账同样见 `562-570`）把 `run.note` 写进 `recordOutcome.error`；`run.note` 若是动态中文（如「预算用尽（协作轮次 3 / 2 轮）…」）没有英文整句；`public/triggers-format.js:114` `skipDetailText()` 无 `lastSkipCode` 时回退 `serverNoteText(lastError)` 返回 `''`；`public/triggers-view.js:492-493` 因 `if (lastError)` 不成立而整行不渲染 |
| B-05 | P3 | 英文界面材料面板的部分原因缺失 | `src/materials.js:342,350`「图片不做 OCR，会按原始文件交给支持图片输入的 Harness」不在 EN 表；`src/materials.js:315`（`未知的解析状态「…」`）与 `339`（`内容实际是 {mediaType}，不是文本；已按原文件处理`）是运行时拼句、无 code+参数；`public/app/controllers/materials.js` 走 `serverNoteText()` 后在英文界面返回空串，原因行消失 |
| B-06 | P3 | 时间线把事件 `reason` 内部 code 直接展示给用户（中英文界面都是） | `public/run-views.js:178` `reason: event.reason || ''`；`public/app/controllers/run-view.js:636-640` 直接 `reason.textContent = row.reason`。事件 reason 是内部码（`budget_exceeded`、`cancel_requested`、`orphan`、`synthesis_retry`、`sandbox_unavailable` 等），中文界面出现 snake_case 英文，英文界面出现 `orphan` 这类非人话 |
| B-07 | P3 | 英文界面审计列表中的部分原因行被整行省略（证据缺失） | `src/audit/from-store.js:254`（recovery 事件 `reason: recovery.reason` 中文整句）、`410`（`run.end` `reason: run.outcome \|\| run.note`）；`public/app/controllers/audit.js:238` 走 `serverNoteText(record.reason)`，英文查不到映射返回空，原因行不显示。`run.recovery` 与 `run.noteParts` 现已带结构化字段，但审计记录落库时没有一并保存可拼句的 code/params |

## 4. 详细说明与修复建议

### B-01 质量检查明细（P2）

- 质量规则在服务端生成中文说明，属于「用户要据以修改」的信息（例如「期望产出 report.md，但没有」「任务 3 与任务 1 的输出首段完全相同」），不是可以省略的装饰文本。
- 建议：`runRuleChecks` 每条 check 保留稳定的 `id`（已有）+ `level` + `taskId`，把 `detail` 改为由前端按 check id + params 拼句；或至少给 `quality` 报告增加 `reasonsCode/reasonsParams[]`。`quality.summary` 同类处理。修复后补：英文界面打开质量弹窗断言无 CJK。

### B-02 续跑弹窗摘要（P2）

- `resumePlanOf` 返回的 `plan` 已带 `completed / tasks / artifacts / skipped / demoted / missing` 计数，前端可以直接复用刚加的 `resume_reused` 模板（以及 `resume_missing` / `resume_demoted` 子句）拼英文；或在响应里补 `summaryCode + summaryParams`（前端旧响应回退 `summary`）。
- 同时处理 `plan.problems` 导致的「无法续跑」提示（`notify(plan?.summary)`）：不可续跑时 `summary` 来自 `plan.problems[].detail` 中文；需要给 `/resume-plan` 的失败分支也带 code 或错误码。

### B-03 触发器自检（P3）

- `manager.test()` 的 checks 是「能不能跑」的判定依据，英文界面整块中文会显著降低可用性。
- 建议：`add(code, level, params, text)` 形式补 `code + params`，前端在 `trigger-test-view.js` 按 code 套模板（`权限与模板`、`监听路径`、`沙箱`、`webhook 口令`、`最近一次事件`、`定时` 及 detail 中的数字/路径用参数填）。

### B-04 触发器失败原因（P3）

- `recordOutcome` 目前只存 `error` 字符串。`run` 已经有 `noteParts` 与 `failures[].reason`，可以顺手存 `errorCode/errorParams`（例如 run.noteParts 的第一段），或 `watchOutcome` 在调用 `recordOutcome` 时连同 `run.noteParts` 一起传。
- 前端 `skipDetailText` 的未知码分支已走 `localizeApiError`，只要后端能给出 code/params 即可显示英文，不再省略整行。

### B-05 材料原因（P3）

- 固定句（图片不做 OCR）只差一条 EN 词表；两条运行时拼接句需要 `materials.js` 给稳定 code + 参数（`unknown_status` 带 status、`sniffed_binary` 带 mediaType），前端按 code 拼句；否则英文界面理由行缺失。

### B-06 时间线事件原因（P3）

- 事件 reason 与状态标签是两套口径：状态走 `stateLabel()` 本地化，reason 却是原始 code。建议加一张 `EVENT_REASON_TEXT` 映射（`budget_exceeded`、`cancel_requested`、`orphan`、`synthesis_retry`、`synthesis_failed`、`plan_invalid` 等），未知码兜底不显示或显示「原因：code」；zh/en 都受益。

### B-07 审计原因（P3）

- 审计是半年后还要能回答「为什么失败」的证据面；英文界面整行省略虽然避免了裸露中文，但等于丢失证据。
- 建议在 `from-store.js` 写 `run.end` / `recovery.resume` 记录时同时写入 `detail.reasonCode`（或 `reasonParts`），前端用同一套 `runNoteText` / `recoveryReasonText` 拼句。

## 5. 已核验的门禁读数（第三轮收尾后）

| 检查 | 结果 |
| --- | --- |
| `npm test` | **1,609 项：1,586 通过 / 0 失败 / 23 跳过**（A-10 收尾的 4 条新单测 + 既有 1,605 项全部通过） |
| `npm run test:e2e` | **55/55 通过** |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过 |
| `npm run visual:check` | 通过（无溢出 / 越界 / 遮罩；首次运行遇宿主忙导致字体加载超时，复跑通过） |
| `npm run lint` | 0 error / **69 warning**（与 A-10 收尾前持平，`public/**` 0 条） |
| `npm run deps:check` | 0 环（250 modules / 872 dependencies） |
| `npm run format:check` | 通过 |
| 本轮静态扫描 | HTML 599 个 id 无重复；静态 dialog 25 个均可访问名；174 个按钮全部 `type`；`public/**` 无 `innerHTML`/`eval`/内联事件；无悬空 ARIA 引用（`data-wiz-for` 不算 `for`）；`.showModal(` 只在 `public/app/dom.js` |

## 6. 建议处理顺序

1. B-01、B-02（英文界面 P2，用户最容易看到的整块中文）。
2. B-03、B-04、B-05（同一个「服务端中文自由文本 → 英文界面缺失」面，按 code+params 模式补齐，改动集中在 `src/triggers/manager.js`、`src/materials.js`）。
3. B-06、B-07（统一事件/审计原因的本地化口径，可与后续审计字段兼容一起做）。

## 7. 仍属边界的项（非本轮新问题）

- `step.error`、CLI 原始 stderr、Harness 输出、`run.prompt` 等运行数据保持原文，不做翻译。
- 用户自填文本（项目备注、模板描述、材料文件名、webhook 自定义 reason）不翻译。
- `run.note` 的服务端中文文本仍保留在接口与落盘里（兼容 CLI/MCP 与旧客户端），界面按 `noteParts` 拼英文；没有 `noteParts` 的历史记录在英文界面仍按 `serverNoteText` 的「查不到则不显示」策略处理。
- 本轮审计是只读的，以上 B-01 ~ B-07 尚未修复；工作树中的前序修复仍未提交、未推送、未升版本。

---

## 8. B-01 ~ B-07 修复记录（2026-12-16）

范围：按 §6 顺序修复 §3 的全部发现。改动仍在工作树，接下来按用户要求提交并推送到远端；未升版本。本轮新增 1 条 E2E（第 56 条），单测 1,609 → **1,612**。

### 8.1 修复对照

| 编号 | 状态 | 改动 |
| --- | --- | --- |
| B-01 | 已完成 | `src/task-graph/quality.js`：每个 check 增加 `params`，`assessQuality` 产出 `reasonItems: [{id, taskId, params}]`（`reasons` 中文整句保持兼容）；`sanitizeQuality` 经 `sanitizeReasonItems` 落盘（`src/note-parts.js`）。`public/app/format.js` 新增 `QUALITY_REASON_TEMPLATE`（8 条规则）与 `qualityReasonLines(quality)`：中文原样，英文按 `reasonItems` 拼句，旧记录过滤中文不裸露；`run-view.js#openQuality` 接入。E2E 56 覆盖英文质量弹窗。 |
| B-02 | 已完成 | `src/task-graph/resume.js`：`rejectPlan`/`nothingToResume`/各 `problems.push` 带 `params`（`graph_truncated` 的 tasks/truncated、`variant`、`taskId`/`whenRef`、`dep`、`path`）。`src/orchestrator.js#resumePlanOf` 返回 `summaryParts`（`resume_reused` + 缺失文件的 `resume_plan_missing`）。`format.js` 新增 `resumeSummaryText(plan)` 与问题模板；`run-actions.js` 的 `notify` 与 `#resume-summary` 改用。E2E 56 覆盖 mock `/resume-plan` 的英文摘要。 |
| B-03 | 已完成 | `src/triggers/manager.js#test` 的 `add(level,label,detail,code,params)` 为 12 类检查项补 `code + params`（`trg_test_ready/template_missing/watch/…`）。`public/triggers-format.js` 新增 `TRIGGER_TEST_TEMPLATE` 与 `triggerTestCheckText(check)`（`watch` 复用 `SKIP_DETAIL_TEMPLATE`，复杂度拆 `triggerWatchCheckText` / `triggerTestParams`）；`trigger-test-view.js` 接入。 |
| B-04 | 已完成 | 触发器统计新增 `lastErrorParts`（`triggers/store.js#recordOutcome` 接收 `parts`、`triggers/schema.js` 清洗与摘要下发、`manager.js` 的 `#watchOutcome` / `#reconcileTrackedRuns` 传 `run.noteParts`）；`triggers-format.js#skipDetailText` 英文界面按 `notePartsText` 拼句，不再整行消失；单测补 `skipDetailText` 断言。 |
| B-05 | 已完成 | `src/materials.js` 为「未知解析状态」「内容实际是 X，不是文本」生成 `reasonCode/reasonParams`；`summarizeMaterials` 与 `sanitizeMaterials` 保留条件字段；`format.js` 新增 `materialReasonText(item)`，`materials.js` 控制器列表改用；`i18n.js` 补「图片不做 OCR…」与两条动态模板英文；`test/materials.test.js` 补未知状态断言。 |
| B-06 | 已完成 | `format.js` 新增 `EVENT_REASON_TEXT`（36 个事件原因码 → 中文短句）与 `eventReasonText(code)`（未知码保留原样）；`run-view.js` 时间线 `row.reason` 改用 `eventReasonText`，中英文界面都显示人话；E2E 56 断言英文时间线显示 `Budget exhausted`。 |
| B-07 | 已完成 | `src/audit/schema.js` 接受并脱敏 `reasonParts`（递归 `scrubPartValue`），读侧 `audit/redact.js#maskRecord` 对参数逐层掩码路径；`from-store.js` 的 `recovery.resume` 与 `run.end` 写入 `reasonParts`（分别取 `recovery.reasonCode/reasonParams`、`run.noteParts`）；`format.js` 新增 `notePartsText` 与 `auditReasonText(record)`，`audit.js#auditRow` 接入；`test/audit-redact.test.js` 补保留/脱敏断言。 |

### 8.2 测试与验证读数

- 单测：`test/i18n.test.js` +1（第三轮拼句覆盖质量/续跑/材料/审计/事件/自检）、`test/task-graph.test.js` / `test/resume-plan.test.js` / `test/materials.test.js` / `test/audit-redact.test.js` 补结构化字段断言；单测总数 1,609 → **1,612**。
- E2E：`e2e/ui.e2e.mjs` 55 → **56** 条（新增「英文界面——质量理由、时间线事件原因、续跑摘要按 code 拼句」）。

| 检查 | 结果 |
| --- | --- |
| `npm test` | **1,612 项：1,589 通过 / 0 失败 / 23 跳过** |
| `npm run test:e2e` | **56/56 通过** |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过 |
| `npm run visual:check` | 通过（无溢出/越界/遮罩） |
| `npm run lint` | 0 error / **69 warning**（与修复前持平，`public/**` 0 条） |
| `npm run deps:check` | 0 环（250 modules / 875 dependencies） |
| `npm run format:check` | 通过 |

---

## 9. 外部复核收尾（2026-12-16）

范围：回应外部复核列出的 P1 / P2 项；代码与测试提交见 `0190dc9`（17 files）。版本边界已核对：收到复核时 `main` / `origin/main` 为 `86c710b`，父提交 `f9c484c` 已包含 C / A / B 三轮代码修复，工作树干净；并不存在「代码只在未提交工作树」。行为覆盖矩阵见 `docs/architecture/frontend-behavior-coverage-2026-12-16.md`（本报告 §9 引用它，不替代前三轮报告）。

### 9.1 处理对照

| 复核项 | 级别 | 处理 |
| --- | --- | --- |
| 核心功能行为级 E2E 缺口 | P1 | 覆盖矩阵按恢复条 / 更新 / Harness 保存与密钥 / 续跑 / 分支 / 质量弹窗 × 正常·失败·取消·重复·切换·恢复六维列出证据；新增 5 条 E2E（57 大图 Fit、58 更新失败与重开重置、59 续跑方案/确认失败与分支失败/取消、60 恢复继续失败与忽略取消/切视图、61 Harness 保存/密钥失败与 Esc 丢弃、在途防重入）。E2E 56 → **61**。 |
| 审计 `run.end` / `recovery` 英文原因仍可能缺失 | P2 | `src/audit/from-store.js`：`run.end` 的 `reason` 改为说明优先（`run.note || run.outcome`），有 `noteParts` 始终写 `reasonParts`；`recovery.resume` 无稳定 `reasonCode` 时也按 `recovery_custom` 写结构化片段。`public/app/format.js#auditReasonText`：结果码（`ok/partial/…`）按当前语言显示；英文界面历史中文原因明确标注「历史记录中的原始原因：…」保留证据，不再整行省略。审计读写继续脱敏。补单测。 |
| 设置页信息架构与风险分区（D-05） | P2 | `index.html` 设置按 7 类组织并加 `#settings-nav` 目录；「工作目录与权限」类合并完全访问、沙箱隔离与网络，使用 `高风险选项` 徽标、细边与后果说明，长边界说明折叠为 `<details>`；新增「模型与 Harness」入口（关闭设置并聚焦 Harness 列表）。筛选/导航/滚动同步拆到 `public/app/settings-nav.js`（登记静态白名单），`settings.js` 从 967 行降到 929 行且无新增 lint 告警。 |
| 工作流 Fit 可读性 | P2 | `canvas.js#fitView` 改为可读优先：`FIT_MIN_ZOOM=0.65`（手动缩放仍到 0.45），新增 `target='selection'`，全图放不下时保持 65% 并在 `#wf-zoom-note` 明确提示；`#wf-fit` 改名「适配全图」，新增 `#wf-fit-selection`「适配选中」并在无选中时禁用；缩放比例继续显示在 `#wf-zoom`。切换模板/新建草稿清除旧提示。 |
| 触发器状态区重组 | P2 | `triggers-view.js` 把 `#trg-status` 分为「定义状态 / 调度状态 / 执行历史」三块：定义含开关、模板、配置是否有问题；调度含健康卡、服务运行说明、上次触发、下次预计；历史含上次运行、最近运行、触发原因、失败原因与最近失败列表；Webhook 与文件监听区保留在尾部。 |
| 屏幕阅读器 / 真实缩放 / 原生目录 / 真实 Harness 人工验收 | P3 | 未宣称完成；在覆盖表 §5 列出待人工清单与当前自动化边界。 |
| `ui.js` 与大型控制器治理 | P3 | 核实 `ui.js` 现为 610 行，仅保留 DOM 查表与会话壳层 helper（统一响应、在途按钮锁、目录选择已分别在 `error-i18n.js`、`app/dom.js`）；本轮未回堆 `ui.js`，只做设置导航小步拆分。未做大规模重构。 |
| 修改范围边界 | 说明 | 本轮因审计结构化原因改动 `src/audit/from-store.js`，并为新模块登记改动 `src/server.js` 一行；已在覆盖表 §4 明确说明。后续纯 UI 批次应回到 `public/**` + 测试范围。 |

### 9.2 回归验证读数

| 检查 | 结果 |
| --- | --- |
| `npm test` | **1,613 项：1,587 通过 / 3 失败 / 23 跳过**；3 条失败均为已知后端计时偶发（`lifecycle.test.js` B01、`runner.test.js` T02 / T07），单独复跑 `lifecycle + runner` **41/41 通过** |
| `npm run test:e2e` | **61/61 通过** |
| `node --test e2e/desktop.e2e.mjs` | 1/1 通过 |
| `npm run visual:check` | 通过（无溢出/越界/遮罩） |
| `npm run lint` | 0 error / **69 warning**（与基线持平） |
| `npm run deps:check` | 0 环（251 modules / 878 dependencies） |
| `npm run format:check` | 通过 |

### 9.3 仍属边界的项

- 历史（本轮之前）已落盘且没有 `reasonParts` 的中文审计原因，英文界面只能标注原始中文，无法翻译；新记录均有结构化片段。
- 分支在途切运行的场景未单列 E2E（模态期间不能切视图；方案在途切运行由 A-02 覆盖）。
- 人工验收四项（屏幕阅读器、真实 200% 缩放、原生目录选择器、真实 Harness 全流程）仍需在发版前人工完成；自动化通过不等价于人工验收通过。

### 9.4 推送后 CI 回归修复

首次推送后的 GitHub 浏览器冒烟失败并非产品功能回归，而是两条既有 E2E 依赖预置模板顺序（两份模板同毫秒创建时 `updatedAt` 排序不稳定）；修复过程中又暴露并处理两个前端竞态：

- 工作流模板列表：`switchTemplate` 对「当前已落地模板」改为无操作，并用 `state.templatePending` 区分在途切换——重复点击当前模板不再重新拉取并重置已选节点/缩放，同时后续点击其它模板仍会推进 `templateSeq`，保留「先点慢、后点快，后点胜出」（R2-10）。
- 设置分类目录：平滑滚动开始后的第一帧滚动事件不会再按旧位置把刚点中的目录项抢回上一类（点击后 700ms 内忽略滚动同步）。
- E2E：显式选中带汇合节点的模板/任意节点，避免默认顺序；等待错误 toast 后再显式等按钮恢复，避免 toast 先于 `finally` 的时序差；工作流/设置/更新/恢复相关断言已复跑。

复跑读数：`npm run test:e2e` **61/61 通过**；关键用例（大图 Fit、模板切换防连点、第 4 批信息架构）连续 **5 轮 3/3 通过**；`npm run lint` 0 error / **69 warning**；`npm run format:check` 通过。本节修复提交在代码提交 `0190dc9` 之后；工作树与远端头指针在下方最终提交后保持一致。
