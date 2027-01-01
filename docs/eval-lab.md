# 本地评测实验室（阶段 4C）

本文说明 iColink 阶段 4C「本地评测实验室」的任务集、离线基准报告口径、CLI 入口、
隐私边界与真实评测的额度纪律。核心实现位于 `src/eval-lab/`，全部是纯函数与静态数据：
**不启动 Harness、不调用模型、不联网、不写运行数据、不获取数据目录写租约、不自动修改
评分权重/模板/设置、不消耗任何真实额度。**

## 1. 固化评测任务集（版本 1.0）

任务集是仓库内可版本化的合成数据，位于 `src/eval-lab/tasks.js`
（常量 `EVAL_TASK_SET_VERSION = '1.0'`），共 8 个通用合成任务，覆盖 6 类能力：

| 类别 | 含义 | 任务 id |
| --- | --- | --- |
| `code_review_bugfix` | 代码审查 / 修 bug | `code-review-null-guard`、`bugfix-boundary-off-by-one` |
| `independent_review` | 需要独立复核的技术结论 | `independent-review-cache-claim` |
| `evidence_citations` | 证据 / 引用控制（材料支撑结论） | `evidence-citation-control` |
| `multi_step_planning` | 多步计划 / 拆解 | `multi-step-planning-migration` |
| `consensus_divergence` | 多模型共识 / 分歧 | `consensus-architecture-tradeoff`、`consensus-incident-root-cause` |
| `cost_budget` | 成本敏感 / 预算约束 | `cost-budget-triage` |

每个任务包含以下有界元数据（均经 `normalizeTaskSet` 校验）：

- `id`：`^[a-z0-9][a-z0-9-]{2,40}$`，唯一；
- `title`（≤120 字符）、`category`（上表枚举）、`prompt`（≤1200 字符，通用合成任务文本）、
  `deliverable`（≤400 字符）；
- `rubric`：1–12 条人工/规则可判标准，每条 `{ id, criterion, method: rule|human|auto, weight }`；
- `requiredCapabilities`：能力标签数组（≤12）；
- `reviewExpectation`：`required_independent | recommended_independent | optional | none`。

任务集文本不含密钥、私人信息或本机绝对路径。非法/重复/缺字段/超界任务不会导致抛错：
校验时跳过并只以 `code + count` 统计（如 `invalid_task_category`、`duplicate_task_id`、
`task_field_truncated`），不保留原始非法值。

`icolink eval list --json` 会输出任务集版本、策略版本、类别计数与任务完整元数据。

## 2. 离线结果数据集（fixture）

报告输入是离线 JSON fixture（最小形态）：

```json
{
  "schema": 1,
  "synthetic": true,
  "taskSetVersion": "1.0",
  "results": [
    {
      "taskId": "code-review-null-guard",
      "mode": "single_model",
      "harness": "alpha",
      "routing": "baseline",
      "state": "COMPLETED",
      "outcome": "ok",
      "durationMs": 1000,
      "quality": { "verdict": "ok" },
      "reviews": [{ "status": "PASS", "independenceOk": true }],
      "findings": { "fixed": 2, "open": 1, "reopened": 0, "acceptedRisk": 0, "waived": 0, "missed": 1 },
      "citations": { "required": 4, "provided": 4, "supported": 3 },
      "usage": {
        "tokens": { "value": 100, "source": "measured" },
        "cost": { "value": 0.01, "source": "measured" }
      },
      "budget": { "status": "within" },
      "finalVerdict": "accept"
    }
  ]
}
```

字段口径（全部有界、白名单读取）：

- `taskId`：必须是任务集里的任务 id；缺失或未知任务按跳过统计（`missing_task_id` / `unknown_task`）。
- `mode`：`single_model`（兼容别名 `single`）、`consensus`、`roundtable`、`relay`、`lead`、
  `workflow`、`other`；非法值落为 `unknown` 并计数。共识 vs 单模型对比使用
  `mode === 'consensus'` 对 `mode === 'single_model'`。
- `harness`：字符串或 `{ id, version }`（也支持 `harnessVersion`）；id 需符合白名单字符且经
  凭据脱敏检查，非法值落为 `unknown` 并计数。
- `routing`：可选，`baseline` 或 `scored`（别名 `default/static/none` 与 `score/routed`）；
  评分路由 vs 基线对比使用 `routing === 'scored'` 对 `routing === 'baseline'`。
- `state`：`COMPLETED | FAILED | TIMED_OUT | CANCELLED | BLOCKED`；`outcome` 稳定小写码。
  成功率分母只含状态已知的终态记录；`COMPLETED` 且 outcome 非失败类才计成功；
  `COMPLETED` 但缺 outcome 的旧记录按成功兼容并计 `missing_outcome`。
- `durationMs`：0–7 天；缺失/非法/超界落为 `null`（未知耗时），不编 0。
- `quality.verdict`：`ok | attention | defective`，其余按未知并计数。
- `reviews`：最多 16 条；`status` 为 `PASS | REQUEST_CHANGES | REJECT | UNREVIEWED`，
  **只有 `independenceOk === true` 的终审计入独立复核统计**，有真实结论但不独立的计入
  `unverified`，不显示为通过。
- `findings`：对象 `{ fixed, open, reopened, acceptedRisk, waived, missed }` 或状态数组；
  单字段 0–1000，超界夹紧并计 `invalid_findings`；缺失时该条 finding 指标为未知。
- `citations`：`{ required, provided, supported }`，非负整数且 `supported ≤ provided ≤ required`，
  不一致时夹紧并计 `citations_inconsistent`；缺失时引用覆盖为未知。
- `usage.tokens` / `usage.cost`（或 `usage.costUsd`）：数字或 `{ value, source }`，
  `source ∈ measured | estimated | unknown`。未知保持 `value: null`，**绝不补 0**；
  旧记录「只回报 Token、费用写成 measured $0」经 `normalizeCostMeasure` 降级为未知并计
  `legacy_zero_cost`。
- `budget`：`{ status: within|exceeded|degraded|paused }`（也兼容 `withinBudget/exceeded/degraded/paused`
  布尔字段），非法值落为 `unknown`。
- `finalVerdict`：`accept | accept_with_notes | revise | reject`，非法/缺失落为未知并计数。

**隐私边界**：引擎只读取上述白名单字段；`prompt`、`output`、`raw`、`cwd`、`path` 等任意额外
字段被忽略，不进入报告、哈希之外的结果或人类摘要。所有 ID 文本做白名单与凭据脱敏检测，
所有数组/字符串/计数有上限（结果最多 500 条、任务最多 32 个、文本截断），校验问题只输出
稳定 code 与计数，不输出原始值。数据集顶层 `synthetic` 必须显式为 `true/false` 并在报告中
原样标注；缺失/非法按 `false` 并计 `synthetic_flag_missing_or_invalid`。输入声明的
`taskSetVersion` 与当前任务集不一致时提示 `task_set_version_mismatch`，仍按 taskId 匹配。

## 3. 报告指标与对比口径

`buildEvalReport` 输出有界脱敏 JSON，`renderEvalReportText` 输出有界中文摘要。报告顶层含：

- `taskSetVersion`、`policyVersion`（固定 `1.0`）、`generatedAt`、`synthetic`、
  `readOnly: true`、`changesApplied: false`、`modelCalls: false`；
- `inputDigest`：归一化任务集 + 归一化排序后结果 + 校验计数的 SHA-256；
- `contentHash`：除 `generatedAt` 外整份报告内容的 SHA-256。因此**同一输入（即使结果顺序
  不同、附带被忽略的额外字段、生成时间不同）得到相同的 `inputDigest` 与 `contentHash`**；
- `taskSet`（仅任务元数据，不含 prompt）、`summary`、`coverage`、`byTask`、`byHarness`、
  `byMode`、`comparisons`、`recommendations`、`validation`、`notes`。

聚合指标（`summarizeRecords`）按任务、Harness、模式分别给出：

- 成功率 / `stateCounts` / outcome Top N；
- 耗时：`avg / median / max / total` 与未知条数（分母为 0 时全部为 `null`）；
- 质量：`ok / attention / defective / unknown` 与 `okRate`（分母 0 为 `null`）；
- 独立复核：`reviewed / passed / requestChanges / rejected / unverified / passRate`（分母 0 为 `null`）；
- Finding：`fixed / open / reopened / acceptedRisk / waived / missed`、`fixedRate`、未知条数；
- 引用/证据：`required / provided / supported`、`citationRate`、`evidenceCoverage`；
- Token / 费用三态：`known / value / source(measured|estimated|mixed|unknown) / measuredRuns /
  estimatedRuns / unknownRuns`。费用未知时 `value: null`、`note: 费用未知（API 未返回计价）`，
  效率口径为 `duration_only`（`costIncluded: false`、`avgCostUsd: null`），仅使用耗时；
  学校 API 等不返回计价的场景按此展示，不把未知当 0 也不阻断对比；
- 预算控制：`within / exceeded / degraded / paused / unknown`、`withinRate`、`exceededRate`；
- `finalVerdict`：各结论计数、`accepted` 与 `acceptRate`。

### 共识 vs 单模型 / 评分路由 vs 基线

`comparisons.consensusVsSingle` 与 `comparisons.scoringRoutingVsBaseline` 两臂各自聚合，
每臂至少 **3 条**结果（`minArmSamples = 3`）才判定为 `sufficient`：

- 样本不足或数据不可区分时：`status: 'insufficient_data'`，`reason` 为
  `no_data`（两臂都没数据）/ `missing_arm`（一侧没数据）/ `min_samples_not_met`（每臂不足 3 条），
  `deltas: null`，对应建议 `direction: 'unknown'`、`quantified: null`，**不编造结论**；
- 样本足够时：`deltas` 给出对照减基线的观测差值（比例保留 4 位小数，耗时 ms，费用 USD），
  含 `successRate / qualityOkRate / reviewPassRate / evidenceCoverage / fixedRate /
  avgDurationMs / avgCostUsd / exceededRate / missedFindings`；费用任一侧未知时 `avgCostUsd` 为 `null`；
  并给出按任务分解的 `perTask`（单任务同样需要每臂 ≥3 条才给差值，否则 `insufficient_data`）。

`recommendations` 仅输出只读建议：以 `successRate`（缺失时退回 `qualityOkRate`）与阈值
±0.05 判断 `gain`（≥0.05）/ `shrink`（≤-0.05）/ `neutral`，并在 `quantified` 中记录
基线与对照数值和差值；任一对比样本不足时方向为 `unknown`。存在费用未知记录时附加
`cost_unknown_duration_only` 提示。建议**不会**自动修改评分权重、模板、设置或派活。

## 4. 如何离线复现

```bash
# 查看固化任务集（纯数据，不执行模型）
node bin/icolink.js eval list --json
node bin/icolink.js eval list

# 用仓库内合成示例 fixture 生成报告
node bin/icolink.js eval report --input docs/evals/example-fixture.json --json
node bin/icolink.js eval report --input docs/evals/example-fixture.json

# 运行 4C 测试
node --test test/eval-lab.test.js
```

示例文件（均明确标注 `"synthetic": true`，体积小、无敏感数据）：

- `docs/evals/example-fixture.json`：72 条合成结果，覆盖 8 个任务、单模型基线/评分路由单模型/
  共识三组对照，并包含 `school-api` 费用未知样例；
- `docs/evals/example-report.json`：由上述 fixture 在固定时间生成的示例报告。同一 fixture
  任何时候重新生成，`inputDigest` 与 `contentHash` 都应与示例报告一致（`generatedAt` 可变）。

`icolink eval report --input` 只接受本地 JSON（上限 2 MB）；`--json` 时 stdout 只有纯 JSON，
错误一律写 stderr；非法 JSON / 缺失文件返回码 1。该命令不创建 core、不读写 `~/.icolink`、
不获取写租约、不启动 Harness、不联网、不写运行记录。

## 5. 战略止损线说明

阶段 4 成功指标要求：在选定任务集上，多 Harness 共识/复核 + 评分路由相对单模型/无结构协作
应有可量化增益；否则触发战略收缩（转 Orca 增强层 / 聚焦评测工具）。本实验室用
`consensusVsSingle` 与 `scoringRoutingVsBaseline` 给出可复现的观测依据：

- 样本不足（每臂 < 3 条）时报告只给 `insufficient_data` / `unknown`，**不应也不能**据此刻意
  宣布胜利或失败，需继续积累正式样本；
- 样本足够时看 `deltas` 与 `recommendations` 的方向：持续 `shrink` 或长期 `neutral` 应作为
  战略收缩/调整任务集或协作结构的讨论输入；
- 是否收缩由主人结合报告、成本与真实场景决定；引擎不会自动改评分权重/模板/设置，也不会
  自动停止或派发任何任务。

## 6. 真实评测：需主人批准额度与执行步骤

本轮**没有**执行任何真实评测，也没有新增模型调用或真实 Harness 额度消耗；`icolink eval`
不提供真实运行子命令。若将来要用真实 Harness 收集数据，必须由主人显式批准额度与范围后
另行发起（例如参考 `scripts/planner-real-eval.mjs` 的显式 `--real` 门控模式，未批准时默认
拒绝运行）。推荐人工步骤：

1. 主人确认任务集版本、参与 Harness/模型、预算上限（Token/时长/费用）与是否允许真实调用；
2. 在隔离的临时 `ICOLINK_HOME` 与临时工作目录中，由已批准的入口或人工逐条运行任务集，
   记录每条结果的 `taskId/mode/harness/routing/state/outcome/durationMs/quality/reviews/
   findings/citations/usage/budget/finalVerdict`；
3. 只把上述有界元数据写入离线 fixture（**不要**写入 prompt、输出正文、绝对路径、密钥或
   raw；非合成数据必须显式写 `"synthetic": false`）；
4. 用 `node bin/icolink.js eval report --input <fixture.json> --json` 生成报告，人工复核后归档；
5. 若需测试真实调用，测试必须使用 mock/离线 fixture，不得在测试中触发真实 CLI 或模型。

## 7. 本轮未做 / 限制项

- 不提供真实批量运行入口，不自动执行真实评测，不消耗额度；
- 不修改既有评分权重、派活策略、费用 unknown 口径、模板或设置；
- 不接入桌面 UI（仅库 + CLI + 离线 fixture/报告 + 文档）；
- 任务结论判定仍由人工/规则按 rubric 离线填写到 fixture，引擎只做聚合与对比；
- 报告是只读观测，不自动回写历史运行或评分账本。
