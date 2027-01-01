# Lantern AI Context & Linkage Regression Eval (`scripts/ai-eval/`)

用于对 Lantern 各 AI 入口的**上下文组装质量**、**跨入口联动**和**防剧透边界**做可重复回归评测。所有场景均基于仓库内 `tests/fixtures/` 中的公开测试书（`weave-lamp.txt/.epub`、`pregloss-usher.txt/.epub`、`real-mixed.txt/.epub`、`minimal-text.pdf`），零外部依赖。

**所有后端提示词均由 App 真实 Rust 组装层产出**（`src-tauri/src/commands/ai/context/eval.rs`），不再维护任何 JS 提示词镜像。前端引用打包直接 import App 的 `src/services/aiHandoff.ts`（`request-builder.mjs`）。

## 快速运行

```bash
# 1. 一键 Dry-run（无需 API key，不联网；自动调 Rust 真实组装层产出提示词并执行 promptChecks）
npm run eval:ai
node scripts/ai-eval/run-eval.mjs --rust --dry-run

# 2. 跑 AI 评测单测（自动调 Rust 产出真提示词后跑 tests/ai-eval.test.ts）
npm run test:ai-eval

# 3. 查看单个场景的完整组装提示词
node scripts/ai-eval/run-eval.mjs --rust --dry-run --scenario S04 --full-prompt

# 4. 机器可读 JSON 输出 / 复用已生成的 Rust prompts 文件
node scripts/ai-eval/run-eval.mjs --emit-requests /tmp/req.json
cd src-tauri && LANTERN_EVAL_REQUESTS=/tmp/req.json LANTERN_EVAL_OUT=/tmp/prompts.json \
  cargo test --lib commands::ai::context::eval -- --ignored
cd .. && node scripts/ai-eval/run-eval.mjs --dry-run --fail-on-defect --rust-prompts /tmp/prompts.json

# 5. 真模型评测（仅本地/GitHub Actions，不写入任何密钥文件）
LANTERN_EVAL_KEY="<your-key>" \
LANTERN_EVAL_MODEL="deepseek-chat" \
LANTERN_EVAL_BASE_URL="https://api.deepseek.com/v1" \
node scripts/ai-eval/run-eval.mjs --rust --live --gate --fail-on-defect --out report.json
```

## `expectedDefect` 与 `defectRef` 约定

为了在不阻塞检查的前提下持续追踪已知待修缺陷，`scenarios.json` 中尚未修复的场景可以标记：

```json
"expectedDefect": true,
"defectRef": "#2"
```

- **当前仍失败**：在 `--fail-on-defect` 模式下仅打印「已知缺陷」（不计入 `FAIL`，不导致非零退出）。
- **已全部通过**：打印「已修好，请删掉 expectedDefect 标记」并以退出码 `1` 失败，强制要求在修复 PR 中同步移除 `expectedDefect`（及对应的 `defectRef` / `knownDefect`），把该场景转为正式回归门禁。
- **未标记 `expectedDefect` 的场景失败**：按普通 `FAIL` 处理，在 `--fail-on-defect` 下返回退出码 `1`。

## 组装架构（全部走 App 真实代码）

讨论类（`ai_chat`、右键引用、查词卡问 AI、解释追问、讨论页）、查词卡（`learning_card`）、解释（`explain`）、翻译（`translation`）、X-Ray（`xray`）以及后台阅读辅助（`pregloss`、`sentence_gloss`、`weave`，S21–S23、S27）这全部入口的后端提示词，均由 App 自己的 Rust 代码与 `src-tauri/src/commands/ai/context/` 产出（请求里的 `entry` 字段选组装函数）。

- **前端交接包**：`request-builder.mjs` 直接 import `src/services/aiHandoff.ts`（Node 22.18+ 默认去类型运行 `.ts`），为全部场景导出 `--emit-requests` JSON；`tests/ai-eval-requests.test.ts` 在无 Rust 的前端 `npm run test:unit` 中校验全部场景的请求打包。
- **离线确定性**：`context/eval.rs` 不发网络请求，意图消歧和向量检索按「没有结果」走（与 App 失败回退路径一致）；后台阅读辅助以捕获回调拦截首次发给模型的消息（不写缓存、不调网络）。
- **CI 门禁**：`ci.yaml` 的 Backend 作业在每个 PR 跑 `npm run eval:ai` 与 `npm run test:ai-eval`（复用已编好的 `--all-features` 测试产物）；真模型评测（`ai-eval-live.yml`）同样使用 Rust 产出的提示词。

## 真模型评测（攒批 / 手动触发）

`batch-verify.yml` 每批调用 `ai-eval-live.yml`（也支持 `workflow_dispatch` 手动触发）：`run-eval.mjs --live --gate --rust-prompts ...`。硬门槛：不准有回答说「没提供上下文」、不准漏剧透词（都要 0），关键词命中率 ≥ 90%，至少 90% 的场景真的收到了模型回答（密钥失效、全部 401 时算失败，不算通过）；仍标 `expectedDefect` 的场景不计入。需要仓库 secret `LANTERN_EVAL_KEY`（测试专用 key），`LANTERN_EVAL_BASE_URL`、`LANTERN_EVAL_MODEL` 选接口和模型；没有 key 时跳过并提示。报告 JSON 上传为 `ai-eval-live` 附件。
