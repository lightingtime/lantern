# Lantern Fork · Windows & Antigravity 维护规则

本仓库 `lightingtime/lantern` 为 `OA-Creation/lantern` 的个人分支，当前工作区运行在 **Windows + Antigravity** 环境中，共享约定仍以 [`AGENTS.md`](../../AGENTS.md) 与 [`docs/arch/map.md`](../../docs/arch/map.md) 为准。本文件仅补充本机与 Fork 分支的差异，避免与上游规则冲突。

## 1. 环境与工具链
- **无本机 Rust / MSVC 工具链**：本机具备 Node.js 与 npm，可直接验证前端；Rust 编译、Clippy、`cargo test` 与 Windows NSIS 安装包构建全部在 GitHub Actions 上完成。
- **GitHub CLI（`gh`）**：通过 Antigravity GitHub 插件提供的 `C:\Users\Daoxian\.gemini\config\plugins\github\skills\github\scripts\gh.cmd` 调用（不要安装独立裸 `gh`）。若首次初始化遇到 PowerShell `Get-FileHash` 识别异常，先将 `$env:PSModulePath` 设为 `C:\WINDOWS\system32\WindowsPowerShell\v1.0\Modules`。

## 2. 本机快速验证（改动提交前必跑）
- `npx tsc --noEmit`
- `npm run typecheck:tests`
- `npx eslint src/ harness/`
- 针对改动相关的纯 Node 单元测试：`node --test tests/i18n-keys.test.ts tests/ai-*.test.ts tests/model-check.test.ts ...`
- 注：`scripts/check-type-scale.mjs` 等脚本含 Linux 路径假设，在 GitHub Actions Ubuntu CI 上完整执行；需要 Playwright Chromium 的测试在本机未下载浏览器时会跳过/报错。

## 3. Fork 推送与 Windows 安装包构建
- **远程仓库**：`origin` 为 `lightingtime/lantern`，`upstream` 为 `OA-Creation/lantern`。同步上游时优先保留 Fork 定制提交（如 `fork-windows-build.yml`、MiMo TTS、Google Gemini 等），不直接改写上游 `AGENTS.md` / `CLAUDE.md` 主体结构以降低合并冲突。
- **发布到个人仓库**：可直接推送到 `origin main`（或功能分支后合并），无需走上游 `OA-Creation/lantern` 的 `ccr/auto_merge` 合并队列。
- **构建与下载安装包**：见 `.agents/skills/fork-build/SKILL.md` — 触发 `fork-windows-build.yml`，等待完成并下载 `lantern-windows-nsis` 产物到本地，执行静默安装（`Lantern_*_x64-setup.exe /S`）并校验 `%LOCALAPPDATA%\Lantern\lantern.exe` 的时间与大小已更新后，静默删除下载的安装包文件。
