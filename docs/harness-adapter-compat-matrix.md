# 统一 Harness 底座：Adapter 契约与兼容矩阵（阶段 4B）

- 范围：阶段 4B；不新增模型调用/真实 Harness 额度，不改写现有 runner 执行路径，不升版本号。
- 既有基础（本轮复用，不重复实现）：
  - `src/harness-adapter.js`：九方法 `ADAPTER_METHODS`、`createHarnessAdapter`、`normalizeHarnessResult`（空输出 `completion:'empty'`、取消/超时/截断/部分完成、usage 三态与未知不编 0）。
  - `src/runner.js`：`executeHarness` 唯一出口调用 `normalizeHarnessResult`，保留 `raw` / `stderr` / `usage` / `limits` / `filtering` / `rawTruncated` 等诊断字段。
  - `src/capabilities.js`：声明/探测/未知三种能力来源；`src/compatibility.js`：`verified` / `changed` / `local` / `unknown` 四态版本兼容。
  - `src/parsers.js` + `src/runner.js`：结构化解析的 `onDegrade` 计数（`parserUnknownEvents` / `parserNonJsonLines`）与脱敏原始行保留，步骤卡片/原始输出可见。
  - `scripts/compat-harnesses.mjs`：真实 CLI 回归脚本，默认只列计划，`--yes` 才真实调用，已有脱敏与有界摘要。

## 1. 预设 Adapter 契约落地

新增 `src/harness-adapters.js`，为所有内置预设与自定义 Harness 提供可验证的 adapter 对象（仍使用既有 `createHarnessAdapter` 工厂，九方法缺失时立即拒绝）：

| 方法 | 默认委托 | 说明 |
| --- | --- | --- |
| `detect` | `registry.inspectHarnessAsync` | 本地探测安装/版本；测试可注入 |
| `capability` | `capabilities.declaredFromPreset` + `buildProfile`（`probe:true` 时 `registry.readHelpAsync`） | 默认不启动子进程，只回放声明 |
| `auth` | `registry.authStatusFor` / `authSourceFor` | 只返回状态/来源，不返回密钥值 |
| `prepare` | `runner.buildInvocation` | 与现有启动参数构造完全一致 |
| `execute` | `runner.executeHarness` | 结果再经 `normalizeHarnessResult`，保留扩展/诊断字段 |
| `stream` | `parsers.createStreamParser` | 按 `streamFormat` 选择解析器并透传回调 |
| `cancel` | 触发传入的 `AbortController.abort()` | 进程树终止仍由 runner 的 `killTree` 负责；不伪造进程已退出 |
| `resume` | 核对能力画像 `resume` 证据 | 当前 runner 没有会话恢复执行路径：`status:'not_implemented'`、`resumed:false`，不伪装成功 |
| `normalizeResult` | `harness-adapter.normalizeHarnessResult` | 取消/超时/空输出/截断/未知 usage 口径与 runner 一致 |

入口：
- 独立 helper：`adapterForPreset(preset, deps)`、`listPresetAdapters(deps)`、`adapterFor(id, { harnesses, deps })`、`listAdapters({ harnesses, deps })`、`adapterFromHarness(harness, deps)`。
- `ConfigStore`：`adapterFor(id, deps)`、`listAdapters(deps)`（自动覆盖内置预设 + 自定义 Harness，并带入已保存的密钥/能力缓存；只构造对象，不触发探测或执行）。
- `deps` 可注入 `detect/capability/auth/prepare/execute/stream/cancel/resume/readHelp/profile/secrets`，测试不触发真实 Harness 调用。

**诚实边界**：编排器/默认执行路径仍直接使用现有 `runner/registry/parsers`，本轮只落地 additive 契约与委托，并非“所有调用方已完成真实迁移”。后续新增 Harness 的常规步骤仍是：
1. 在 `src/registry.js` 的 `PRESETS` 声明 id、命令、参数、版本参数、认证、模型/地址方式、`streamFormat` 等（或由用户添加自定义 Harness）；
2. 如需要新能力，在 `src/capabilities.js` 增词表/模式，在 `CAPABILITIES` 相关测试补证据；
3. 如需要新流格式，在 `src/parsers.js` 增解析器并上报 `onDegrade`，并在 `runner`/测试覆盖；
4. 无需另写 adapter：`src/harness-adapters.js` 自动覆盖所有 preset 与 custom；如需要特殊行为，再通过 `deps` 或专门适配器注入；
5. 同步 i18n/测试/文档，并运行 `npm test` 与（主人批准额度时）`npm run compat -- --yes`。

## 2. 兼容矩阵（只读、机器可读）

入口（同源数据，均不调用模型、不执行真实 Harness 任务、不跑 --help 能力探测、不写盘、不含密钥/绝对路径；只复用现有本地探测结果与能力画像缓存）：
- CLI：`icolink compat matrix [--json]`
- HTTP：`GET /api/compat/matrix`（需要启动令牌）
- 代码：`buildCompatMatrix({ harnesses, profiles, now })` / `ConfigStore.compatMatrix()`

每个 Harness 输出（有界：最多 100 项、名称/版本 80 字符、文本 120 字符、限制/诊断最多 12 条）：
- `detected` / `probeOk` / `enabled` / `detectionStatus`（`detected` / `probe_failed` / `not_detected`）/ `missingCode`
- `version` 与 `compatibility`（`code`: `verified|changed|local|unknown`、`stale`、当前/画像版本、运行时状态）
- `capabilities`：`source`、`stale`、`counts`（`proven`=本机 help 探测确认；`declared`=预设声明支持未验证；`absent`=预设明确声明不支持；`unknown`=无证据，四者之和=能力词表长度）、`declaredUnsupported`
- `parser`：是否结构化（`claude-json` / `dsh-json`）、`degradeTracking` 与降级提示（未知 JSON 事件/非 JSON 行会保留脱敏原始行并计数；纯文本不计数）
- `limitations`（稳定代码，如 `not_detected`、`probe_failed`、`version_profile_changed`、`version_unknown`、`runtime_self_check_not_run`、`experimental`、`auth_missing`、`declared_unsupported`）
- `diagnostics`：`{ code, hint }` 诊断指引（文本只来自固定常量表，经脱敏/路径屏蔽/截断）
- 顶层 `schemaVersion`、`generatedAt`、`readOnly:true`、`modelCalls:false`、`limits`、`counts` 汇总。

版本兼容与解析降级保持既有判定语义，不编造“已验证版本表”：没有版本号就是 `unknown`，有版本但未做运行时自检是 `local`，画像版本不一致是 `changed`；能力证据中 `proven/declared/absent/unknown` 严格区分，不把未知伪装成支持。UI Harness 详情页已补充轻量只读行：能力证据计数、解析提示、诊断指引（复用现有详情面板，无新增大卡片/渐变）。

## 3. 真实 CLI 回归门槛（默认不消耗额度）

`npm run compat` / `scripts/compat-harnesses.mjs`：
- 默认只列计划并返回 0；只有显式布尔 `--yes` 才真实调用 CLI（`--yes=1` 之类的值形态不会触发）。
- `--plan` 与 `--yes` 同时出现时拒绝执行（`conflicting_flags`），避免误触发真实额度。
- `--json` 始终输出单一纯 JSON，进度走 stderr；真实结果含 `summary`（`total/completed/failed/byState/byFailure`）与稳定失败分类（`timeout`、`no_run`、`auth` 等）。
- `--only` / `--timeout` / `--keep` 继续可用；临时 `ICOLINK_HOME` 隔离，结束后清理；错误/stderr 先脱敏再截断 ≤300，不含 prompt 正文与凭据。
- 本轮未执行任何真实 Harness/模型/额度调用。

### 主人批准额度后的扩展矩阵步骤

本机已验证范围见 [`docs/operations.md`](operations.md#真实-harness-兼容性测试)（Codex/OpenCode/WorkBuddy/DSH 曾实跑通过；Claude Code/Gemini CLI/Cursor Agent/Qwen Code/Ollama/Aider/Copilot CLI 等仍未在本机实跑，不得标为已验证）。批准后按以下顺序：

```bash
npm run compat                                   # 先看计划（不调用）
npm run compat -- --json --only claude,gemini    # 仍只列计划，确认已检测到的项
npm run compat -- --yes --only claude --timeout 180 --json   # 主人逐项批准后执行
npm run compat -- --yes --only gemini,cursor,qwen,ollama,aider,copilot --timeout 180 --json
icolink compat matrix --json                     # 回归后重看只读兼容矩阵（不调用模型）
```

- 只对本机实际已检测安装的 Harness 执行；未安装项不会执行，矩阵里保持 `not_detected`。
- 每项真跑都会真实消耗对应 CLI/账号额度；建议一次只跑一个或明确批准的子集，先看 `summary.byFailure` 与 JSON 结果，再更新 `docs/operations.md` 的已验证版本表。
- 遇到失败先按 `failure` / `byFailure` 分类排查（限流、鉴权、无运行记录、超时等），不要用重复重试掩盖问题。
- 扩展回归不改变 `~/.icolink` 真实数据；`--keep` 会保留含凭据副本的临时目录，排查完请按临时目录安全规则清理。
