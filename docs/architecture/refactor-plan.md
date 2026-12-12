# 结构治理：定稿与收尾

基线 `162c98b` · 当前 `430671c`（本地 `main`，领先 `origin/main` 85 个提交）· 2026-12-12

这份文件取代此前按批次追加的记录。审计基线以来共 113 个提交、115 个文件、
+22,016 / −14,711 行，全部收敛到下面几张表；过程叙述留在 git 历史与
`CHANGELOG.md`，这里只保留结论、偏差和还要做的事。

## 一、结论

审计点名的八处入口，**文件级基本完成**：合计 21,382 → 7,678 行（−64%），
六个已降到 1,200 行以下；`orchestrator.js`（1,960）与 `workflows.js`（1,707）
仍偏大，但都已腰斩。

**函数级只完成了一半**，三处反例必须写进来：

- `src/routes/runs.js` 的 `handleRuns` 复杂度 **158**，是全仓最高的函数。
  `server.js` 的 571 确实没了，但最大那一段只是换了位置、没被切开。
- `src/config.js#updateOverride`（72）与 `bin/commands/mcp-clients.js`（76）
  与基线**完全持平**——整块搬移不改变内部结构，这类"搬迁式拆分"不应记为完成。
- `src/orchestrator.js#start` 351 行 / 复杂度 99，是现在最该动的单个函数，
  比继续拆画布事件的收益高一个量级。

因此本轮的验收刻度从"文件行数"改成"**最坏单函数复杂度**"：行数会骗人，
复杂度不会。后文的目标与门禁都按后者重设。

## 二、验收快照（2026-12-12，本地 `main`）

| 检查 | 命令 | 结果 | 判定 |
| --- | --- | --- | --- |
| 单元与集成 | `npm test` | 1,409 项：1,391 通过 / 0 失败 / 18 跳过 | 通过 |
| 浏览器冒烟 | `npm run test:e2e` | 7/7 | 通过 |
| 严格视觉审计 | `npm run visual:check` | 无溢出、越界或遮罩 | 通过 |
| ESLint | `npm run lint` | 0 error / 157 warning | 通过（不阻断） |
| 依赖图 | `npm run deps:check` | 203 模块 / 659 依赖 / **0 环** | 通过 |
| 格式 | `npm run format:check` | **192 个文件未格式化** | 未接入 CI，见 §4.3 |
| 密钥扫描 | `npm run check:secrets` | CI 内通过 | 通过 |

工作树干净；`routes/` 之间无互相 import；`src`、`public`、`bin`、`desktop`、
`scripts` 五个目录下 183 个 `.js` 文件，除三个 CLI 入口外**无孤儿模块**。

## 三、八个入口文件：行数与最坏复杂度

行数为 `wc -l`。复杂度取 ESLint `complexity` 告警中的最大值；
"区域"含该文件迁出的子模块（例如 `server.js` 一行对应 `src/routes/` 全体）。

| 文件 | 基线行 | 现在 | 区域最坏复杂度 | 判定 |
| --- | ---: | ---: | :--: | --- |
| `public/app.js` | 7,215 | 604 | 114 → **45** | 完成（主入口只做装配） |
| `bin/icolink.js` | 1,253 | 206 | 76 → **76** | 文件级完成，命令内部未拆 |
| `src/server.js` | 2,596 | 626 | 571 → **158** | 文件级完成，函数级未完成 |
| `src/store.js` | 2,189 | 1,123 | 33 → **27** | 纯逻辑已抽，状态机未整理 |
| `src/orchestrator.js` | 3,495 | 1,960 | 121 → **99** | 进行中，`start` 未拆 |
| `src/mcp-tools.js` | 794 | 494 | 144 → **68** | 完成 |
| `public/workflows.js` | 2,583 | 1,707 | 55 → **38** | 基本完成，画布事件留 |
| `src/config.js` | 1,257 | 958 | 72 → **72** | 纯函数已抽，`updateOverride` 未动 |

合计 **21,382 → 7,678（−64%）**；最坏函数复杂度 **571 → 158（−72%）**。
两句都要写：前者是文件数换来的，后者才是可维护性。

迁出的模块：`src/orchestrator` 16、`src/routes` 16、`src/task-graph` 10、
`public/workflows` 9、`bin/commands` 8、`src/audit` 6、`public/app` 5、
`public/app/controllers` 14、`src/sandbox` 4、`src/http` 3、`src/store` 3、
`src/config` 2、`src/mcp-tools` 2。

## 四、审计的四个横向项：三项未做，一项只做了一半

### 4.1 空 catch（未处理）

`public/` 下仍有 **31 处** `.catch(() => {})` 或等价写法，与审计时的 ~30 处
持平。拆分只是让它们散到了各控制器里，问题没变。

做法不是逐个删，而是先立约定：新增 `runUiAction(fn, { label })` 包装器，
用户主动操作（保存 / 导出 / 共享 / 恢复）必须给出 toast 或表单错误；
后台轮询允许静默但要留诊断；权限、状态、持久化错误不得无声忽略。
原有 31 处按此分类，只改"用户主动操作"那一类。

### 4.2 注释（策略未定）

`docs/architecture/` 已建立，但源码里仍有 **365 处** `A-409` / `P-309` / `U04`
一类批次编号。处理原则写死，不再讨论：

- 解释"为什么不能这样改"的（安全边界、状态迁移、并发时序）**保留**；
- 只标记"哪一批加的"，随下次重构顺手删；
- 新增注释**禁止**再写批次编号，改用行为描述 + `docs/architecture/` 链接。

### 4.3 静态门禁（半完成）

`lint`、`deps:check`、`check:secrets`、`visual:check` 已在 CI 中，这部分达成。
两个缺口：

1. **`format:check` 没接 CI，且有 192 个文件不通过**。要么做一次
   `npm run format` 的纯格式提交（用 `git diff -w` 复核无逻辑变化）后接入，
   要么删掉这个脚本——现状是最坏的：脚本在、门禁不在、数字还在涨。
2. **warning 计数不再是有效刻度**。基线 160 → 现在 157，看似下降，但
   `complexity` 告警从 102 **升到 107**：一个 40 复杂度的函数拆成两个 28 的，
   告警数从 1 变 2，总量反而涨。门禁应改为"最坏单函数复杂度"与
   "单文件行数"，见 §7。

### 4.4 JSDoc 类型（未做）

全仓仅 **1 处** `@typedef`。优先给四个跨模块结构补类型，别铺开：
`RunRecord`、`TaskSnapshot`、`PublicRun`（`publicRun()` 的返回值）、
`HarnessProfile`。落点是 `src/store.js`、`src/orchestrator.js`、
`src/mcp-tools.js`、`src/server.js` 的公共出入参。

## 五、与原审计方案的偏差（有意为之，不再回改）

| 审计建议 | 实际做法 | 理由 |
| --- | --- | --- |
| `app/state.js` `api.js` `navigation.js` `events.js` | `app/dom.js` `ui.js` `format.js` `session-list.js` `shell.js` | `ui.js` 收 DOM 引用、`shell.js` 收视图切换与事件装配；`session-list` 是最大的一块列表，单独成模块比塞进 `state` 清楚 |
| `orchestrator/strategies/` 四个文件 | 单个 `strategies.js` + `lead-execute.js` | 三种策略共用同一组注入（runStep / runSynthesis / onNote / isCancelled），拆四份会产生四份相同参数表；lead 还要管任务图，本来就在别处 |
| 10 组领域路由 | 16 组（多出 export / stats / updates / uploads / workspace） | 按真实端点密度分，不按概念分；宁可多一个 60 行的文件 |
| 单独 `http/middleware.js` | **不建**：Host / Origin / Bearer / 请求体上限 / 错误映射仍在 `server.handle` 唯一入口 | 安全边界一旦有第二个入口，就会出现"某条路由忘了校验"。这条是审计自己强调的原则，落实时以原则为准 |
| `workflows/schema.js` 拆分（低优先） | 未动 | 审计的判断正确：1,135 行仍围绕定义/校验/编译/展开，内聚 |

审计"不建议为了拆分而拆分"的清单已逐项核对：`src/task-graph`、`src/audit`、
`src/artifacts`、`src/storage`、`src/core.js`、`src/mcp-permissions.js`、
`src/mcp-idempotency.js`、`src/projects/shares.js` 自基线以来**合计只改了
1 行**（`audit/redact.js`）。这条守住了，是本次治理最值得保留的纪律。

## 六、Batch 6：收尾清单

按收益排序，一次只做一项；每项都先补回归再搬代码。

### 6.0 先推送（不是代码任务）

本地 `main` 领先 `origin/main` **85 个提交**，全部结构治理只存在于这台机器。
在做任何进一步重构前先 `git push`，否则一次误操作就要重做 113 个提交。

### 6.1 `src/routes/runs.js`：把 `handleRuns`（复杂度 158）按端点拆开

现状：一个 108 行的 `/api/run` 分支 + 一个嵌套极深的 run 子资源分支
（cancel / board / steps / synthesis / queue），复杂度 158，全仓最高。

做法：每个端点一个 `handleXxx(core, req, res, ctx)`，顶层用
`[匹配器, 处理器]` 表驱动；`assertProjectScope`、`authorizeCwd`、
`checkRate` 这类共用校验留在文件内，不下放到处理器里复制。
`sendJson` / SSE 生命周期不改。

验收：`test/api*.test.js`、`test/b07-*.test.js` 逐端点回归；`runs.js` 最坏
复杂度 ≤ 40；`server.js` 不再增长。

### 6.2 `src/orchestrator.js#start`：拆成"归一"与"装配"两段

现状：351 行、复杂度 99。前 150 行是纯输入归一（harness 解析、模型覆盖、
prompt 上限、共享/依赖/材料上限、超时、预算），后 200 行是建 run、写
materialPrompts、设并发、返回。

做法：`orchestrator/run-spec.js` 收"input → 规范化 spec"（可单测、不落库、
不读 store）；`start` 只保留 spec → `store.createRun` → 调度准备。
`resolveGraphAndMode` / `resolveProjectScope` / `resolvePermissionPolicy`
已在 `admission.js`，直接复用，不再搬第二遍。

验收：新增 `test/run-spec.test.js` 覆盖 8 类拒绝（缺 harness、未安装、
bridge 未起、prompt 超长、材料超限、依赖非法、imports 非数组、图片无视觉）；
`start` ≤ 150 行、复杂度 ≤ 30；orchestrator ≤ 1,750 行。

### 6.3 `bin/commands/mcp-clients.js`：复杂度 76，与基线持平

按子命令（list / add / remove / login / probe）拆函数，参数解析与退出码不动。
验收：CLI smoke 全过，最坏复杂度 ≤ 30。

### 6.4 横向四项

顺序：`runUiAction` 约定（4.1）→ `format` 门禁决策（4.3）→ JSDoc 四个
typedef（4.4）→ 注释清理（4.2，随重构顺手做，不单开一批）。

### 6.5 可选（收益低，最后做）

`workflows.js` 的 `bindNode` / `renderPreview`；`store.js` / `config.js`
内部整理。这些是"还能更好"，不是"现在有病"。

## 七、目标调整

| 项目 | 原目标 | 调整后 | 理由 |
| --- | --- | --- | --- |
| `orchestrator.js` | ≤ 1,200 行 | **≤ 1,600 行**，且 `start` ≤ 150 行 | 剩下的是调度骨架（controllers / slots / budgets 的所有权）。再往下切就会把三张表拆散，违反"共享状态不复制"——这正是审计自己警告的过度重构 |
| 主门禁 | warning 总数下降 | **最坏单函数复杂度**：改动文件 ≤ 40；单文件 ≤ 800 行 | warning 计数会被"拆分本身"抬高（见 §4.3），不能当刻度 |
| 存量例外 | — | 白名单：`workflows/schema.js`(155)、`bridge.js`(146)、`routes/runs.js`(158，待拆) | 前两个审计已判定低优先；第三个是 §6.1 的对象，拆完即移出白名单 |

`lint:strict`（`--max-warnings 0`）在 §6.4 完成后才有意义，现在接会直接阻断。

## 八、明确不做

- 不引入 TypeScript 或构建工具。零依赖、前端零构建是明确取舍，JSDoc +
  ESLint + 依赖图足够。
- 不把配置拆成多个 JSON 文件。原子写入、备份、兼容迁移的价值高于物理分离。
- 不动 `src/runner.js` 的执行生命周期（进程树终止、输出限制、脱敏、资源归还
  集中管理本身是对的）。
- 不为"看起来更模块化"再拆 `task-graph/`、`audit/`、`artifacts/`、`storage/`。

## 九、固定动作（每批照做）

1. 先补/确认回归，再搬代码；一次只改一个边界。
2. 新文件跑 `npx prettier --write <files>`；**不要对整文件跑**——会把
   +27/−17 的纯搬移变成 +347/−218（已有教训）。
3. `npm run lint` 不新增 warning（以最坏复杂度为准），`npm run deps:check` 0 环。
4. `npm test` + `npm run test:e2e` + `npm run visual:check`。
5. 更新本文件的行数与复杂度刻度、`CHANGELOG.md` 的用户可见变化。

### 调度骨架的所有权（动 `#runStep` / `#execute` / `cancel` 之前先看）

| 资源 | 谁创建 | 谁释放 | 不能外移的理由 |
| --- | --- | --- | --- |
| 运行级 `AbortController` | `#runStep`、`#attemptSynthesis` 各建一个 | 同函数的 `finally` | `cancel()` 靠 `controllers.size` 判断"还有没有人在跑"，漏删一个死信号会让整次运行收不了尾 |
| 全局信号量 / Harness lane / 运行额度 | `#acquireSlots` | 返回的 `releaseSlots`，在 `finally` 里调 | 三条槽位按"lane → 全局 → 预算"逆序归还；只搬 acquire 不搬 finally 必然泄漏（用例：三种终态后 `queueStats` 必须归零） |
| 每运行临时表（`sandboxPlans` / `limitPlans` / `materialPrompts` / `materialsByRun` / `crossProjectChecks`） | `start()` | `#execute` 的 `finally` | 只对一趟运行有效；释放点必须与"模式跑完"同一处，否则重试会读到上一趟的沙箱结论 |
| 预算账本 `budgets` | `start()` | `#cleanup` | 闸门、记账、授权三处都读它；搬走任一处就会出现"界面显示已授权、闸门仍判超限" |

执行段已收进 `#runOnce`（建控制器 → 拿槽 → 执行 → finally 归还），
控制器与 `releaseSlots` 的配对只出现在那一处；`#runStep` 的复杂度告警
（原 42）随之消失。**推论**：`#runStep` 可以外移，但必须整段（含 `finally`）
搬，并把 `controllers()` 与 `releaseSlots` 的配对作为模块的返回契约；
`cancel` 与 `start` 族留到最后。
