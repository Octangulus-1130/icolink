# 评分、派活与校准口径（阶段 4A）

本文是 Harness 实证评分、派活建议/探索采样与只读校准报告的统一口径说明，内容与
`src/harness-score/policy.js`、`build.js`、`extract.js`、`calibration.js`、
`src/task-graph/assign.js`、`src/task-graph/assignment-audit.js`、`README.md` 及设置页
文案保持一致。**评分只读观察、不写回历史运行、不调用模型、不产生额外 Harness 额度。**

## 1. 六个维度与权重

默认（maker / lead）维度权重合计 1：

| 维度 | 键 | 默认权重 | 说明 |
| --- | --- | --- | --- |
| 完成可靠性 | `reliability` | 0.24 | `COMPLETED` 且产出非空（有 `expectedOutput` 时需交付物存在）= 1，否则 0；排除用户取消、预算截断、BLOCKED、外部配额/账单类失败 |
| 产出质量 | `quality` | 0.28 | 由四个子维按有效样本重归一化：规则质量 0.45 · 交付物齐套 0.25 · 引用有效 0.15 · 用户确认 0.15 |
| 复核通过率 | `review` | 0.16 | 仅认 `independenceOk === true` 的终审：首版 PASS = 1；经历 `REQUEST_CHANGES`/`REJECT` 后最终 PASS = 0.5；终审未通过 = 0；无独立复核 = 未知 |
| 效率 | `efficiency` | 0.14 | 同桶同模式耗时/成本中位数归一；有成本观测时 `0.6 × 耗时 + 0.4 × 成本`，成本未知时只用耗时 |
| 稳定性 | `stability` | 0.12 | 步骤级运行卫生：完成 = 1，解析降级 = 0.5，自身失败 = 0；外部额度/环境类失败不计分子；失败步骤只计一次，history 重试不重复计样本 |
| 协作行为 | `collaboration` | 0.06 | `0.6 × finding 修复率`（经历 `REQUEST_CHANGES` 后最终 PASS）+ `0.4 × 结构化交接块合规` |

角色桶权重（`ROLE_WEIGHTS`）：

| 角色 | reliability | quality | review | efficiency | stability | collaboration |
| --- | --- | --- | --- | --- | --- | --- |
| maker / lead | 0.24 | 0.28 | 0.16 | 0.14 | 0.12 | 0.06 |
| checker | 0.20 | 0.24 | 0.26 | 0.08 | 0.10 | 0.12 |
| verifier | 0.20 | 0.26 | 0.24 | 0.08 | 0.10 | 0.12 |
| synthesizer | 0.20 | 0.34 | 0.14 | 0.18 | 0.10 | 0.04 |

综合分 `S = 100 × Σ(w_d × s_d) / Σw_d`，仅对有效观测维度按权重重归一化。缺失/未知维度
保持 `score: null`，**不补 0 或 100**；桶回退链为 `(type, role) → (type, *) → (*, role)
→ (*, *)`，回退来源记录在 `bucketUsed` / `fallbackFrom`。

## 2. 先验、收缩与置信档

- 先验参数 `thetaPrior` 默认 4（允许 0.5–12）；`review` 的 Beta 先验强度取 `theta / 2`，其余
  比例维度取 `theta`。连续维度先验均值取 0.5。
- 任务类型能力画像先验 `p0`：
  - 无画像 / 未标注 / 未按任务类型筛选：`p0 = 0.5`；
  - `proven`（本机探测确认）：`CapFit = 0.6`，`p0 = 0.535`；
  - `declared`（预设声明）：`CapFit = 0.4667`，`p0 = 0.4883`；
  - `unknown`（未知）：`CapFit = 0.4167`，`p0 = 0.4708`；
  - 预设显式不支持：`p0 = 0.325`；
  - 公式：`p0 = 0.5 + 0.35 × (CapFit - 0.5)`。
- 时间衰减：`w_i = 2^(-Δt_i / H)`，`H = halfLifeDays` 默认 30（范围 7–180），`days=0`
  查看全期时不衰减；版本不一致的历史样本权重再乘 0.3（`versionDriftWeight`）。
- 收缩：`p̃ = (α·p0 + Σw·y) / (α + Σw)`；比例维度给 Beta 后验 95% 可信区间，连续维度用
  加权标准误近似。效率/稳定性同样以连续维度近似区间。
- 置信档（`confidence`）：
  - `insufficient`（样本不足）：`n_eff < 3` 或半宽 `> 0.35`；
  - `preliminary`（初步）：`n_eff < 10` 或半宽 `> 0.15`；
  - `stable`（较稳定）：其余。
  - 只有 `preliminary` / `stable` 进入排序（`rankEligible`）；`insufficient` 不给派活加/减分。

口径常量集中在 `src/harness-score/policy.js` 的 `POLICY_VERSION = '1.0-batch1'`，评分卡与
校准报告都带同一 `policyVersion`；改口径必须同步改文档与测试。

## 3. 评分对派活的影响：`assignInfluence = assist | off`

- 默认 `empiricalScoring.enabled = true`、`assignInfluence = 'assist'`：只作**低权重辅助**，
  使用可信下界 `scoreLower`：
  - `stable` 用完整低权重，`preliminary` 只保留 1/4，`insufficient` 不使用；
  - 加分项 `bonus = clamp((scoreLower/100 - 0.5) × 12 × weight, -6, +6)`，不会覆盖硬约束与用户点名；
  - 候选排序仍以能力证据（proven/declared/unknown）、负载、历史完成率为主；用户 `prefer`
    只要未被硬性淘汰就优先采用；只有预设**明确声明不支持**（ABSENT）才硬淘汰，`unknown`
    不当成「不支持」。
- 显式 `assignInfluence: 'off'` 时，`assignmentScoresFor()` 直接返回空对象，实证评分不影响
  派活排序，评分卡仅作展示观察；设置 `empiricalScoring.enabled = false` 时同样不参与派活
  并关闭评分展示。配置读取会把缺失/未知值规范为 `assist`，`off` 只接受显式设置。
- 无候选时不静默编造默认执行者：派活结果返回空 `harnessId` 与原因（硬约束拒绝/无可用候选）。

## 4. 探索采样（默认关闭）

- `empiricalScoring.explorationRate` 默认 **0（关闭）**；只接受 0–0.5 的有限数值，非法/缺失
  一律回落 0，不夹到上限。设置页/PATCH 对越界值返回 400 并写审计（只记录前后值）。
- 启用条件（全部满足才可能抽样）：
  1. 评分未关闭且 `assignInfluence !== 'off'`；
  2. 任务不是高风险（任务/模板 `riskLevel=high`、`highRisk=true`，或点名了
     `reviewer`/`verifier`/`checker`）；
  3. 用户没有点名 `prefer`（存在有效 prefer 时直接采用，不探索）；
  4. 存在非首选候选，且该候选 `n_eff < 10`（无评分记录按 0 样本）、排序分与第一名差
     `≤ 15`；双方都有实证下界时下界差也 `≤ 15`；
  5. 随机抽样命中（`random() < explorationRate`）；抽样权重 = 分数接近度 × 样本稀缺度。
- 软约束优先：硬约束淘汰的候选永远不会被探索选中；无合格候选时即使 `rate = 1` 也回到第一名。
- 每次派活写入有界 `assignmentAudit`（每任务最近 32 条，候选摘要最多 8 个）与
  `assignment.decided` 事件：只含 ID/桶/角色/策略版本/分数/负载/`exploration`/
  `reasonCode: 'exploration_sample'`，不含任务正文或输出。公开投影只给最近 8 条摘要且不含
  候选明细。
- 探索采样本身不直接调用模型；但命中后可能把任务派给非首选 Harness，真实运行时仍按该
  Harness 的正常额度计费，因此默认关闭，启用与风险由用户显式承担。

## 5. 校准/评估报告（只读）

`GET /api/harness-scores/calibration` 与 `icolink scores calibration` 共用
`buildCalibration()`，输出 `readOnly: true`、`changesApplied: false`：

- **不改权重/先验/theta/策略/探索率**，不写盘、不调用模型、不创建 trial 运行；
- 样本充足度：按 Harness 的 `nTotal/nEff`、置信档分布、覆盖维度与缺失原因（`no_samples`、
  `no_quality_coverage`、`no_review_coverage`、`no_collaboration_coverage` 等）；旧记录缺字段
  按 `unknown` 统计并给 `legacy_records` 提示，不估算；
- 先验 vs 实证：逐维给权重、先验权重/实证权重、收缩区间与小样本放大提示（`overAmplified`），
  仅作观察；
- 探索统计：`totalAssignments / explorationCount / explorationRatio`、按桶分解、同桶探索 vs
  非探索对照（每桶至少 5 条才给对照），并固定提示选择偏差与不可据此自动调权；
- trial 留出：`kind='trial'` 与正式运行分开统计（正式评分排除 trial）；报告不会自动创建
  trial，需用户显式发起并承担真实额度；
- 费用未知覆盖：观测数、measured/estimated/unknown 计数、未知占比、效率维度仅耗时占比
  （`durationOnlyRate`）；健康提示 `cost_unknown` / `cost_caution`；
- 建议与偏差代码：`no_auto_weight_change`、`exploration_off_or_unhit`、`holdout_missing`、
  `trial_benchmark_opt_in`、`ledger_stale`/`ledger_behind` 等，均有界截断（`CALIBRATION_LIMITS`）。

## 6. 费用未知三态（不编 0、不阻断预算）

- 用量三态：`measured`（Harness 实测回报）、`estimated`（明确标注的估算，如 Aider 估算）、
  `unknown`（未回报/不可判定/格式非法）。`unknown` 统一落为 `value: null, source: 'unknown'`，
  **绝不退化成 0 或 $0**；旧记录「只回报 Token、费用写成 measured 0」在读取时规范为未知。
- 学校 API 不返回计价：费用保持未知（文案「未知（API 未返回计价）」）；预算的 `maxCostUsd`
  只对已知费用累计判定，未知费用既不按 0 也不触发费用超限；预算仍可用 Token、时长等上限
  控制成本。费用未知不会阻断运行或预算策略。
- 评分效率维度：无已知成本观测时只用耗时（`costIncluded: false`，校准提示「成本未知，只用
  耗时」）；有成本观测时成本占 0.4，`estimated` 样本按半权计入，`unknown` 计为 `costMissing`
  排除计数，不补零。
- 报告/导出/诊断统一展示「未知（API 未返回计价）」或计数，不展示伪 $0；校准与诊断包给
  `costUnknown / costUnknownRate / durationOnlyRate` 等覆盖计数。

## 7. 工作区隔离冲突与评分的边界

- 评分派生（`extract.js`）只读取步骤/任务/复核/用量/Finding/交接信息，**不读取
  `mergeReport.conflicts`，也不会因为发生合并冲突直接扣 Harness 分**。
- 工作区隔离（`workspaceIsolation='task'`）的冲突由合并层处理：非重叠路径自动合并，冲突
  保留相对路径、原因、任务 ID 与人工决定，并置 `needsHuman` 交人处理；冲突内容不会进入
  评分权重或先验。
- 需要如实说明的间接口径：既有 `extract.js` 对 `task.needsHuman === true` 的任务按
  `reliability = 0` 采样并计入 `exclusions.needsHuman`（标 `needs_human`）；隔离冲突会把
  任务的 `needsHuman` 置 true，因此这类任务按「未确认完成」进入现有统计口径，这不是针对
  合并操作新增的专项扣分。人工处理完冲突（`resolved` 且任务完成）后可撤掉 `needsHuman`。

## 8. 隐私、有界与重置/回滚

- 评分卡/校准/派活审计只含计数、比例、区间、桶键、稳定 ID 与错误码；**不含** prompt、标题、
  任务描述、步骤输出、文件正文或工作区绝对路径；自由文本经 `redact`/`clip` 有界脱敏。
- 有界：校准 `harnesses ≤ 32`、`buckets ≤ 24`、`policyVersions ≤ 16`、`bias/advice/notes ≤ 16`、
  每条文本 ≤ 160（备注说明 ≤ 240）；派活审计每任务 32 条、候选 8、公开摘要 8 条；诊断包
  扫描最多 200 条运行、每运行最多 32 任务 / 240 步骤，只出计数。
- 聚合账本（`ScoreLedger`）位于本地数据目录，只存聚合计数、不存正文；本版本未提供
  HTTP/UI/CLI 重置入口（`ScoreLedger.reset()` 仅在模块层存在，页面文案已注明重置留待后续
  批次）；配置中的 `resetAt` 只做 ISO 时间白名单清洗，不会自动删除历史数据。
- 回滚/关闭方式：设置 `empiricalScoring.enabled = false` 关闭评分展示与派活影响，或显式
  `assignInfluence = 'off'` 仅展示；把 `explorationRate` 改回 0 立即停止探索采样。评分与
  探索从不改写历史运行记录、权重或先验，关闭即回到无评分影响的派活行为。
- 历史读取不完整时 `source.degraded` 会标记并只统计可读运行；校准报告不因降级编造数据。
