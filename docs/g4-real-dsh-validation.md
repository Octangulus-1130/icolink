# G4 真实 dsh 规划验证记录（2026-12-31）

本记录只包含本轮允许的 **2 次** 极小真实 dsh 规划调用；没有运行 Codex / WorkBuddy 大任务，没有调用其它真实 Harness 或真实 API 额度，没有修改 `~/.icolink`、`~/.dsh` 或用户工作目录。全部使用临时目录 + 隔离 `ICOLINK_HOME` + 空临时 cwd，脚本结束清理临时目录。

- 环境：Windows；`DeepSeek Harness` `0.2.2-rc.5`（`D:\Apps\Deepseek Harness`）；脚本：`scripts/planner-real-eval.mjs --real --source local --harness dsh --dsh-dir "D:\Apps\Deepseek Harness" --timeout 75000`。
- Prompt：`帮我继续设计你们现在所在的这个软件的优化计划`
- 约束：每次均带 `deadlineAt`/超时；单次 75s 上限；只产草稿、绝不创建 run；失败回退通用多步模板，不落原话单节点。

## 第 1 次（裸 dsh headless，无临时 patch）

- 结果：**未进入模型调用**，3.68 秒后进程退出码 1；planner 回退 `fallback.reason=error` / `code=error`（`message: 进程退出码 1`），`usage` 为空。
- 原因定位（非 prompt / 解析 / 超时问题）：本机 `~/.dsh/profiles/headless/cordis.patch.yml` 没有 `agent-default-model` 配置，且 dsh-headless bundle 默认禁用本机凭据库（`credentials` / `authorization` 被 disabled，需 `.env` 或启动时凭据；见 dsh-headless README「凭据」一节）。dsh headless 在模型调用前就退出 1。
- 未修改 `~/.dsh`；仅在后续用临时 `--patch` overlay 验证。

## 第 2 次（显式临时 `--patch` overlay，仍不改 `~/.dsh`）

- Overlay 内容（临时文件，验证后已删除）：指定 `agent-default-model` 为 `provider: westlake` / `model: deepseek-flash` / `reasoningEffort: max`（与用户桌面 profile 一致），并按 dsh-headless README 恢复 `credentials` / `authorization` / `deepseek-account` 以读取 dsh 自己的凭据库；未复制或输出任何密钥。
- 结果：**真实模型被调用**，共 2 次解析尝试，累计耗时 **100,832 ms**，最后返回 usage `tokens=14840`（`tokensSource=measured`），但 JSON 结构校验失败：`「向你提问」需要填写问题`（模型输出了不带 `question` 的 `ask_user` 节点）。
- 最终行为：planner 受控回退为按软件类模板生成的 5 步计划（非原话单节点），计划卡提示人话「规划模型返回的内容格式不符合要求…」，可在设置更换模型或重试。
- 耗时偏差说明：当次脚本直接调用 `planDraft` 未传 `deadlineAt`，两次尝试各自最多 75s，因此总耗时超过 75s；这不是产品主链路（`buildDraftPlan` 会设置默认 75s 总等待 `totalTimeoutMs` 并将后续调用夹到剩余时间），本轮已补上脚本的 `deadlineAt`，后续真实评测会同样受 75s 总上限约束。
- 未超过 2 次真实调用上限，未做第 3 次。

## 第 2 次后的离线修复（mock 还原真实形状，不新增真实调用）

- 针对第 2 次真实 dsh 失败原因（模型已产出 5 步级 JSON，但其中 1 个 `ask_user` 节点缺 `question`，被整份严格校验拒绝 → 回退通用模板），在 LLM structured plan 严格校验前增加了**安全修复/清理**（`src/planner/structured.js` 的 `repairStructuredPlan`，由 `src/planner/llm.js` 在 `validateStructuredPlan` 前调用；不改严格校验本身）：
  - `ask_user` 缺 `question`：优先用 `title`，其次 `description` 经人话清理提炼为问题（≤500 字）；若都无可用文字（或只含注入指令/代码块），仅删除该 `ask_user` 节点，保留其余步骤并把下游依赖重连到被删节点的上游；支持嵌套 `askUser` 与顶层字段合并；两者同时存在时以嵌套为准并收敛为单一规范形态。
  - `options` 非法/重复/超限或 `recommendedId` 越界：丢弃非法/重复选项（保留最多 6 个合法项），不足 2 个时回退为自由输入（`options=[]`、`allowFreeText=true`）；越界 `recommendedId` 清除；非布尔标记、非法超时/超时策略回退默认值。
  - 缺失/非安全人字段规范化：节点标题缺失时从 `description` 截取（≤60 字），`description` 缺失时由标题补齐，短 `description` 不因修复本身被改写；顶层标题缺失/超长时按摘要/理由/首节点标题规范化。
  - 安全边界不宽松：`findForbidden` 命中禁止字段、未知字段、Harness 子集/未知 Harness、复核独立性、节点 32 上限、`MAX_ASK_USER_NODES`、恶意文本等仍由严格校验拒绝（修复对禁止字段/节点超限直接不接管）；修复后仍非法才按原逻辑重试一次并回退。
- 单测 `test/g4-features.test.js` 新增 3 项：真实形状 5 步含缺 `question` 的 `ask_user` → 仅一次调用即产出 `mode=llm` 计划卡、保留全部 5 步并清理选项/推荐；唯一无内容 `ask_user` → 删除后 0 节点严格失败并回退；越权/未知字段/Harness 子集/独立性/节点上限/4 个 `ask_user` 仍拒绝；另有删除重连、标题/说明规范化断言。`scripts/planner-eval.mjs` 离线评测 18 条与 H1/G3 规划测试保持通过。
- 本轮**没有新增任何真实 dsh 或真实 API 调用**（真实配额保持 2 次已用满）；真实 dsh 是否能在修复后直接产出正式计划仍需主人批准后再验证。

## 结论与改进

1. **未成功产出**：真实 dsh 在 75s 内没有产出可直接采用的 3–7 步详细计划；两次都落入受控回退（通用多步），没有把原话单节点当计划、没有创建 run。
2. **真实瓶颈不是 prompt 长度或解析超时**：第 1 次是 dsh headless profile 缺默认模型/凭据导致启动即退出；第 2 次是模型结构输出（`ask_user` 缺 `question`）未通过严格校验，同时多步推理耗时偏高（单次约 50s 级）。
3. **随后加固**：
   - `src/planner/prompt.js` 明确「一般规划优先直接给可执行步骤；只在确实需要时用 ask_user，且必须写 question」；
   - `scripts/planner-real-eval.mjs` 增加显式 `--real` 门槛、隔离 cwd/数据目录、`deadlineAt` 总等待上限、可选 `--dsh-patch`（不改 `~/.dsh`）与 API 模式；
   - 计划卡回退提示按实际失败类别显示人话（超时/鉴权/连接/格式/未配置等）；
   - 后续离线修复：结构化规划校验前安全修复 `ask_user` 缺 `question`/选项非法/人字段缺失，仅删无内容 `ask_user` 并重连依赖，恶意/越界仍严格拒绝（详见上节，不新增真实调用）。
4. **使用边界（诚实说明）**：本机若直接用 dsh 作为规划模型，需要主人先在 dsh 的 headless profile 配置默认模型与可用凭据（或使用 `--dsh-patch` 临时 overlay），否则本机 dsh 规划会快速失败并回退；更省心的路径是在首次引导/设置里接入自有 OpenAI 兼容 API。产品不会自动改动 `~/.dsh` 或复制其凭据。
