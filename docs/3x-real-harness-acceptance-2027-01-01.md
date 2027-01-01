# iColink 3.x 真实 Harness 验收证据（2027-01-01）

## 环境与隔离

- 操作系统：Windows；Node.js 26.15.1（本轮实际运行）
- 数据目录：每次运行使用 `%TEMP%\icolink-3x-accept-*` 临时目录，未读写 `~/.icolink` 真实数据
- 临时配置：`workspaceRoots=[仓库根]`、`planner.llm.enabled=off`（规则规划）、`empiricalScoring.assignInfluence=off`、`sandbox.mode=off`、`secrets={}`、无自定义 override
- 真实 Harness：Codex CLI `0.167.0-alpha.3.2`、OpenCode `v2.6.4`；WorkBuddy 检测到但本临时配置无凭据，返回 `not_ready`
- 可复查原始摘要：[3x-real-harness-2027-01-01.json](evidence/3x-real-harness-2027-01-01.json)

## 场景结果

| 场景 | Run ID | 状态 / 结果 | 耗时 | 真实步骤（Harness:状态） | 判定 |
| --- | --- | --- | ---: | --- | --- |
| 两 Harness 并行 + 汇总 | `run_XIMDBdiIuCZl` | COMPLETED / ok | 42823 ms | codex:COMPLETED, opencode:COMPLETED, codex:COMPLETED | PASS：Codex/OpenCode 两步并行完成，汇总节点完成。 |
| 两 Harness 接力 | `run_LMdXTyFJ8Xck` | COMPLETED / ok | 42435 ms | codex:COMPLETED, opencode:COMPLETED | PASS：Codex → OpenCode 两跳顺序执行，两节点完成。 |
| 两 Harness 圆桌（1 轮） | `run_v2t-h-d-YjwN` | COMPLETED / ok | 120463 ms | codex:COMPLETED, opencode:COMPLETED, codex:COMPLETED | PASS：Codex + OpenCode + Codex host 三步完成（120.463s，略超 120s budget 标记）。 |
| 两 Harness 圆桌（2 轮，超时取消） | `run_AHKZJwBC44LY` | CANCELLED / — | 114394 ms | codex:COMPLETED, opencode:COMPLETED, codex:COMPLETED, codex:CANCELLED, opencode:COMPLETED | CANCELLED：首轮 3 步完成，第 2 轮因 90s 预算触顶取消；未标成成功。 |
| 主管规划 + 并行分析 + 总结（未生成 verify 节点） | `run_GuCADjzyTAkE` | COMPLETED / ok | 140939 ms | codex:COMPLETED, codex:COMPLETED, opencode:COMPLETED, codex:COMPLETED | BLOCKED（验收项未满足）：真实执行 4 步完成，但规则 Planner 只生成 plan/exec1/exec2/summary，没有 verify 节点，因此不能算独立复核通过。 |
| 三 Harness 并行（WorkBuddy 未就绪） | `run_3saRw2oatWmk` | COMPLETED / partial | 22762 ms | codex:COMPLETED, opencode:COMPLETED, workbuddy:FAILED | PARTIAL：Codex/OpenCode 完成，WorkBuddy 失败 `not_ready`，aggregate 被阻塞；证明失败隔离与 partial 投影，不能算三 Harness 全部成功。 |

## 逐项结论（对应 B07-2）

| 验收项 | 本轮真实证据 | 结论 |
| --- | --- | --- |
| 1. 两个不同 Harness 并行 | `parallel2`（Codex + OpenCode 同时完成，随后汇总） | PASS |
| 2. 三个 Harness 参与一次协作 | `threeharness`：Codex/OpenCode 完成，WorkBuddy `not_ready`，结果 `partial` | 部分环境阻塞（不作为三成功通过） |
| 3. 多轮接力 | `relay2`：Codex → OpenCode 两节点顺序完成 | PASS（两跳） |
| 4. 主管式分配 | `parallel2`、`review` 等由规则 Planner 生成 lead 图并派活；分配与汇总真实执行 | PASS（分配/汇总），完整策略组合仍待补 |
| 5. 圆桌讨论 | `roundtable1`：Codex + OpenCode + host 完成一轮；`roundtable2` 第 2 轮超时取消 | PASS（一轮）；多轮预算内完成未证明 |
| 6. 独立复核 | `review` 真实运行没有生成 verify 节点；仓库有复核单测，但未获真实复核证据 | **BLOCKED** |
| 7. 动态任务拆分 | 规则 Planner 根据提示生成 2–6 节点图（见各 run 的 graphTasks）；运行中动态拆分未另行实测 | 部分通过，运行中拆分 BLOCKED |
| 8. 执行中重新分配 | 本轮未构造安全可控的实时改派真实场景 | **BLOCKED**（未验证，不能写成通过） |
| 9. 中途取消 | `roundtable2` 在第 2 轮预算触顶后状态 `CANCELLED`，已完成步骤保留 | PASS（预算取消路径；未证明手动取消按钮真实进程路径） |
| 10. 单个 Harness 失败处理 | `threeharness` WorkBuddy `not_ready`，其余步骤保留、aggregate BLOCKED、run `partial` | PASS（隔离与如实表达） |
| 11. 运行恢复 | 本轮未做真实 Harness 进程中断→重启恢复闭环（恢复单测通过） | **BLOCKED**（真实环境未验证） |
| 12. 不同 Harness 结果汇总 | `parallel2`、`roundtable1`、`review` 的汇总节点由 Codex 完成并消费上游输出 | PASS（真实汇总节点完成） |

## 复现命令说明

1. 建立 `%TEMP%\icolink-3x-accept-*` 临时数据目录（不要把 `ICOLINK_HOME` 指向仓库或真实 `~/.icolink`）。
2. 写入不包含 secrets 的最小 `config.json`：当前仓库根为 `workspaceRoots`，`planner.llm.enabled=off`，`empiricalScoring.assignInfluence=off`。
3. 用 `ICOLINK_HOME=%TEMP%\icolink-3x-accept-*` 执行 `node bin/icolink.js run ...`，解析生成的 `drf_*` 后执行 `node bin/icolink.js drafts run <draftId> --revision 1 --confirm`。
4. 用 `node bin/icolink.js runs show <runId> --json` 读取脱敏运行快照；本文件的 JSON 摘要记录 Run ID、步骤状态、耗时和 token。

## 发布门禁结论

**未达到 3.x 正式发布门禁。** 当前通过 2-Harness 并行/接力/一轮圆桌/汇总与失败隔离，但三 Harness 全部成功、真实独立复核、执行中改派、真实进程恢复等仍未证明；性能/安全专项另见升级报告。不得把本报告表述为 12 场景全部通过。
