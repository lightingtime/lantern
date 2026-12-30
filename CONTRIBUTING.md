# Contributing to Lantern

Thanks for your interest in Lantern. Bug reports, thoughtful feature proposals, code, documentation, and testing across platforms all help.

## Pull requests

- Start a branch from the latest `main` and keep each pull request focused on one goal. Keep production changes small, ideally around 500 lines or fewer.
- Explain what changed, why it helps, and how you tested it. For interface changes, include screenshots showing the result.
- Use the repository's conventional commit style for commit and pull request titles, such as `fix(reader): ...` or `docs: ...`.
- Keep relevant documentation up to date. See “Code and its docs move together” below.
- Every pull request receives maintainer review. A maintainer will tell you if changes or more information are needed.

## Checks

Pull requests must pass the required `CI ok` check. It runs the applicable Frontend, Backend, Browser smoke, and Docs jobs. The separate `Code and its docs move together` Docs guard also checks pull requests, and holds back the merge in the queue. Checks for Android compilation, reader mark budgets, and dependency audits run when their paths apply. The merge queue runs applicable slower checks and reports `Queue ok` before merge. A maintainer reviews every pull request.

Useful local checks include:

```sh
npx tsc --noEmit
npm run typecheck:tests
npm run lint
npm run test:unit
npm run build
npm run smoke:ci
npm run check:docs
npm run check:design
cd src-tauri && cargo clippy --all-targets --all-features -- -D warnings && cargo test --all-features
```

Run the checks relevant to your change. The workflow definitions and [verification guide](docs/guide/verification.md) describe the current CI checks.

### Code and its docs move together

When code changes, update the current documentation that explains that behavior. The Docs guard uses `scripts/doc-drift.json` to identify paired code and documentation. If a paired document remains accurate, explain why in the pull request description or commit message using `Docs-Unchanged: <rule id> — <reason>`. A docs-only change does not need this note.

## Testing and issue reports

We especially welcome testing and bug reports from Windows and Android users. Most development happens on macOS and iPhone, so reports from Windows PCs and Android devices help us catch platform issues earlier. Include the Lantern version, operating system and version, steps to reproduce, and what you expected and observed. Use the [bug report template](.github/ISSUE_TEMPLATE/bug_report.md) for problems and the [feature request template](.github/ISSUE_TEMPLATE/feature_request.md) for ideas.

## License

By contributing, you agree that your contributions are released under the repository's [MIT license](LICENSE).

---

# 为 Lantern 做贡献

感谢你关注 Lantern。我们欢迎问题反馈、功能建议、代码、文档，以及各个平台上的测试。

## Pull request

- 从最新的 `main` 创建分支。每个 PR 聚焦一个目标，并尽量保持精简，生产代码改动建议控制在约 500 行以内。
- 说明改了什么、解决什么问题，以及如何测试。界面改动请附上效果截图。
- commit 和 PR 标题遵循仓库现有的 conventional commit 风格，例如 `fix(reader): ...` 或 `docs: ...`。
- 及时更新相关文档，规则见下文“代码与文档同步”。
- 每个 PR 都会由维护者审查。维护者会说明是否需要修改或补充信息。

## 检查

PR 必须通过必需的 `CI ok` 检查，其中包含适用的 Frontend、Backend、Browser smoke 和 Docs job。独立的 `Code and its docs move together` Docs guard 也会检查 PR，在合并队列里不通过就不能合并。Android 编译、Reader 标记预算和依赖审计会在改动涉及相应路径时运行。合并队列会运行适用的较慢检查，并在合并前报告 `Queue ok`。每个 PR 都需要维护者审查。

本地常用检查：

```sh
npx tsc --noEmit
npm run typecheck:tests
npm run lint
npm run test:unit
npm run build
npm run smoke:ci
npm run check:docs
npm run check:design
cd src-tauri && cargo clippy --all-targets --all-features -- -D warnings && cargo test --all-features
```

请运行与你的改动相关的检查。当前 CI 检查以工作流定义和[验证指南](docs/guide/verification.md)为准。

### 代码与文档同步

代码行为变化时，请更新解释该行为的当前文档。Docs guard 根据 `scripts/doc-drift.json` 检查配对的代码和文档。如果对应文档仍然准确，请在 PR 描述或 commit message 中使用 `Docs-Unchanged: <rule id> — <reason>` 说明原因。仅改文档时不需要此说明。

## 测试和问题反馈

我们特别欢迎 Windows 和 Android 用户帮忙测试并反馈问题。开发目前主要使用 macOS 和 iPhone，Windows 电脑和 Android 设备上的反馈能帮助我们更早发现平台问题。反馈请附上 Lantern 版本、操作系统及版本、复现步骤、预期结果和实际情况。问题请使用[缺陷反馈模板](.github/ISSUE_TEMPLATE/bug_report.md)，功能建议请使用[功能建议模板](.github/ISSUE_TEMPLATE/feature_request.md)。

## 许可

提交贡献即表示你同意按照仓库的 [MIT 许可证](LICENSE)发布这些贡献。
