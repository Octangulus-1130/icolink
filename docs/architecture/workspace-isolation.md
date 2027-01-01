# 工作区隔离与合并者（批次 7 / C2 MVP）

> **这不是操作系统安全沙箱。**
> 本文的工作区隔离只是文件可见范围与冲突控制：把会写文件的 maker 任务放进授权工作区根内的独立目录，结束后按相对路径确定性合并/冲突交人。它不限制 Agent 进程自身的系统权限、网络或进程可见性；OS 级隔离由 `src/sandbox/policy.js`（`sandbox.mode = off｜prefer｜required`）单独负责，两者结论分开表述、互不替代。Windows 上工作区隔离同样不是安全边界（与沙箱说明一致）。

## 1. 开关（opt-in，默认关闭）

- 全局设置 `settings.workspaceIsolation: 'shared' | 'task'`，默认 `'shared'`。
  - `shared`：所有步骤共用 `run.cwd`，行为与旧版本完全一致（不创建 `.icolink/tasks`）。
  - `task`：仅为**会写文件的 maker 任务**建立任务级隔离目录。
  - 设置页位于「工作目录与权限」的高级分组（默认折叠），明确写明 opt-in、不是安全沙箱、不自动删除。
  - 配置清洗层对非法值回落 `shared`；HTTP `PATCH /api/settings`、运行输入 `POST /api/run`、模板启动 `/api/workflows/:id/run` 对显式非法值返回 `400 workspace_isolation_invalid`。
- 运行记录 `run.workspaceIsolation`；旧记录缺字段按 `shared` 读取。
- 运行输入、模板 `defaults.workspaceIsolation`、模板节点 `writesFiles` 均可选覆盖/声明；旧模板/旧任务缺字段不改变形状。
- 草稿计划阶段（包括 `POST /api/run` 无 `confirm` 的 202 计划卡路径）也校验显式 `workspaceIsolation`：非法值直接 `400 workspace_isolation_invalid` 且不创建草稿；合法值写入草稿 `defaults.workspaceIsolation`，后续确认运行（`/api/drafts/:id/run`）在未重新传值时沿用，显式再传则按新值校验。

## 2. 写文件 maker 任务的确定性判定

`src/workspace-isolation-policy.js` 的 `isFileWritingMakerTask(task)`，按顺序：

1. `approval` / `askUser` / `transform` 等特殊节点直接排除；
2. 显式 `kind`/`role` 若为 `review/checker/verifier/plan/planner/summary/synthesizer/join/approval/ask_user/readonly/read-only/check/transform/condition/input/output/subflow` 排除；显式 `kind`/`role` 不是 `agent/maker`（兼容 `worker/member`）也排除；
3. `taskType` 命中上述排除表也排除；
4. `writesFiles === false` 排除（明确只读），`writesFiles === true` 启用；
5. 否则 `requires` 含 `tools` / `write` / `writeFile` / `file_write` / `files` / `filesystem` / `edit` / `shell` 之一则启用；
6. 都不满足则不启用（保守：没声明就不猜它会写文件）。

模板节点用 `writesFiles: true|false` 或 `requires: ['tools']` 声明；`compileWorkflowTasks` 会把声明带进运行时任务，`normalizeTask` / 落盘清洗 / 公开投影保留该字段（有界白名单）。

## 3. 隔离目录与初始化

- 位置：授权工作区根（`run.cwd`）内 `.icolink/tasks/<runId>/<taskId>/`。不用 `git worktree`，不执行任何写 git 命令。
- 路径安全：复用 `src/storage/workspace-guard.js`（与 `branch-workspace` 同一套边界口径）：
  - 相对路径只接受 `a/b/c`，拒绝绝对路径、盘符、`..`/`.`、空段、Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9/CONIN$/CONOUT$/CLOCK$）、Windows 8.3 短名模式（含 `~1`/`~2` 等）、尾随点/空格、非法字符、超长/过深；大小写按同一路径处理；
  - 每一层 `lstat` 拒绝符号链接/接合点，每个已存在层 `realpath` 必须在根内，且**逐层比对输入段与真实 basename（大小写折叠）**，不一致即拒绝（拦截 8.3 短名/其它真实路径别名）；
  - `.icolink` / `.git` / `.hg` / `.svn` 为受保护路径，检查覆盖**任意一层**（`sub/.git/...` 也拒绝）并基于各层真实路径判断；复制/扫描/合并都不触碰；
  - 种子来源根只能是授权根本身或上游隔离任务目录 `.icolink/tasks/<runId>/<taskId>`；把 `.git`/其它 `.icolink` 子目录或其别名当作种子来源会被跳过；
  - 扫描/合并/人工写回前都会重新校验隔离目录本身逐层无链接、真实路径在授权根内且等于期望任务目录；隔离目录被替换成链接/接合点时该任务不产出 artifacts/changeSet，记 `skipped` 并失败/标 `needsHuman`；
  - 隔离目录初始化失败（例如 `.icolink` 是链接）时该任务失败关闭，**绝不悄悄退回共享 cwd**。
- 初始化种子（白名单复制，不整树拷贝）：
  - 直接依赖且已完成任务的 `artifacts`（若上游是隔离任务且该路径在其 `changeSet` 中且未删除，则直接从上游隔离目录复制，保证下游读到上游真实结果，而不是旧/空文件；上游已删除的路径不播种）；
  - 任务 `inputArtifacts`；
  - `expectedOutput` 中已存在的基线文件（不存在时静默跳过，避免噪音）；其余缺失/越界/链接/受保护路径进入 `skipped`。
- 预算：≤500 文件 / ≤64MB（`TASK_WORKSPACE_LIMITS`），超限文件记 `skipped[{path, reason:'budget'}]` 并置 `truncated`，不静默、不删源。
- 任务执行时子进程 `cwd` 指向隔离目录；spawn 前仍按真实路径复核在授权根内及全局/项目工作目录白名单内。
- 隔离任务的独立复核（`reviewer`/checker）与整体质量评审（`qualityModelReview`）也在隔离任务目录 cwd 运行（同一套根内/cwdGuard 校验），避免复核者看基线旧/缺文件；共享模式或非隔离任务仍使用 `run.cwd`，行为不变。复核步骤只读检查，不写回产物。
- **不自动删除隔离目录**（沿用人工清理/`--yes` 哲学）；只清理本轮合并/人工写回用的内部临时目录 `.icolink/tmp/…`（回滚失败时保留备份临时目录见 §5）。

## 4. changeSet 与数据模型

任务执行后扫描隔离目录对比 base（复制时记录的 sha256 清单，`baseFingerprint` 为其指纹）：

```text
task.workspace = {
  baseFingerprint, copied[], skipped[], changeSet[],
  mergedAt, mergeInto: 'baseline', conflicts[], truncated
}
changeSet[] = { path, op: 'add'|'modify'|'delete', sha256, size }
```

`run.mergeReport = { applied[], conflicts[], decisions[], needsHuman }`。

落盘清洗与公开投影（`src/store/workspace-shape.js`）全部白名单、有界、只允许相对路径/哈希：内部隔离目录绝对路径不落公开形状，`task.workspace.dir` 在清洗时直接丢弃；`copied/skipped/changeSet` 上限 100/100/200，`conflicts` 上限 100，`applied` 上限 200。旧记录没有这些字段时 `workspaceIsolation` 读作 `shared`、`mergeReport` 读作 `null`、`task.workspace` 读作 `null`。

## 5. 合并规则与原子性

运行级合并发生在任务图结算后（`TaskWorkspaceManager.mergeAll`），按路径确定性处理：

- **重叠**：同一运行内多个隔离任务写同一相对路径（大小写等价）→ 所有相关任务都记 `conflicts[{path, taskId, otherTaskId, reason:'overlap', baseSha256, taskSha256, otherSha256, currentSha256, resolved:false}]`，该路径**谁都不自动应用**，不覆盖基线。
- **非法/受保护路径**：归一化失败或落在 `.icolink/.git/...` → 冲突 `unsafe_path`，拒绝写入。
- **基线变化**：目标路径被用户/其他任务/其他并发运行改过，或新增目标已存在、修改/删除目标的当前 sha256 与任务 base 不一致、目标被换成链接/目录 → 冲突 `base_changed`/`unsafe_target`，不覆盖、不猜。
- 只有无重叠且基线哈希未变的路径会自动应用；`changeSet` 的源文件在暂存前重新校验哈希，变了记 `source_changed`。
- **原子性**：每个任务的待应用项先在根内 `.icolink/tmp/…` 暂存，再逐项提交；任一提交失败则回滚已提交项（恢复备份/移除新文件），全部记 `merge_failed` 并交人，不留半写。若回滚恢复本身失败，如实记冲突原因 `merge_rollback_failed`，附带 `rollbackErrors[{path, reason}]`，保留 `.icolink/tmp/merge-*` 备份目录不自动删除，`needsHuman` 保持——绝不声称已恢复/未写入。根级合并锁 + 进程内串行队列保证并发合并同路径不互相踩踏；临时目录成功结束后清理。
- 冲突/失败的任务标 `task.needsHuman = true`；`run.mergeReport.needsHuman = true` 直到所有冲突被人工处理。
- 不实现自动三方文本合并；不实现 Agent 自动「merger」角色调用（无新增模型调用）。MVP 的 merger 是确定性合并步骤 + 人工决策入口。

## 6. 人工出口（merger / 冲突交人）

- 运行详情展示隔离状态/`changeSet` 摘要（只数量）、冲突列表（路径、原因、双方 taskId）、折叠默认关闭；任务行显示隔离变更/冲突/跳过数量。
- API：
  - `GET /api/runs/:id/conflicts` → `{ workspaceIsolation, mergeReport }`（只相对路径与哈希）。
  - `POST /api/runs/:id/conflicts` body `{ taskId, path, action: 'keep-base'|'accept-task'|'mark-resolved', note? }`：
    - 校验鉴权/项目范围/运行启用 task 隔离/冲突存在且未解决；
    - `keep-base` / `mark-resolved` 只记录决定（写审计 `workspace.conflict_decision`），不改文件；
    - 路径必须与冲突记录里的规范 `conflict.path`（经 `normalizeRelativePath` 复核）一致；只差大小写/别名写法时返回 `400 conflict_path_invalid`，不会按请求体写法写回或写审计；
    - `accept-task` 把任务侧文件安全写回：严格校验 run.cwd 真实根内、隔离目录与源文件每层无链接/短名别名、源文件 sha256 等于冲突记录 `taskSha256`、目标当前状态仍等于冲突记录 `currentSha256`（否则 409 `target_changed`），临时文件 + rename 原子替换，失败回滚；写审计。失败文案如实提示检查工作区状态，不宣称一定未写入；
  - 决定写入 `run.mergeReport.decisions[]`（有界 100），对应冲突标 `resolved:true`；全部解决且任务已完成时撤销该任务/运行的隔离 `needsHuman`。
- 人工仍可通过现有文件/产物入口查看工作区文件；`accept-task` 之外的「手工合并文本再覆盖」由用户在自己编辑器完成，再 `mark-resolved` 记录。

## 7. 范围与已知限制

- 仅任务图（主管规划/显式 graph/模板）里的写文件 maker 任务会隔离；`broadcast`/`relay`/`roundtable` 的普通步骤在 `task` 模式下仍共用 `run.cwd`（没有 `task.workspace` 数据模型），旧行为不变。多个隔离任务存在时，整体质量评审使用第一个隔离任务目录作为 cwd（单任务场景即该任务目录）。
- 合并只发生在运行内任务图结算后；运行中途外部改动基线会在合并时报 `base_changed` 冲突（符合「不覆盖、不猜」）。
- 隔离目录不会自动清理；本次只提供基础功能，未做 CLI 清理命令/配额治理。
- 不是安全沙箱：目标路径/链接检查防的是路径逃逸与误覆盖，不限制 Agent 进程在隔离目录外自行读写（除非另开 OS 沙箱）。
