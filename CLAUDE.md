# Lantern — Claude Code Instructions

> Shared conventions live in [`AGENTS.md`](AGENTS.md) — read it first. It is the repo-wide guide for every assistant (Claude Code, Codex, others). This file only holds Claude-specific extras.
>
> Two things in `AGENTS.md` matter most and are easy to get wrong:
> - **One worktree per task.** On maple's Mac never edit code in the main clone; cloud sessions work in their own container clone. Both land by branch + PR.
> - **Land through the merge queue.** `main` refuses direct pushes: open a PR, then enable auto-merge once its fast checks pass and its review is done; the queue runs the slow checks and merges.

## Working rules

**Before writing code, read the account skill `maple-dev-rules`; if you can't read it, tell the coordinator.** It holds the rules shared by maple's software projects. What follows is specific to this repository.

- **Review:** the ordinary reviewer is the read-only `reviewer` agent (`.claude/agents/reviewer.md`). Save the task brief and `git diff origin/main...HEAD` as two temporary files and pass only their paths.
- **UI PRs:** screenshot with a fixed window size, data, language and scheme (Playwright in the cloud), run the `ui-check` agent (`.claude/agents/ui-check.md`) on the 2–3 most changed screens, and put mockup, screenshots and the diff table in the PR.
- Only one thread edits `src/pages/Reader.tsx` at a time. New keys in `src/i18n/en.json` and `zh.json` go in at their alphabetical position.

## Stack

- **Backend:** Rust, Tauri 2, SQLite (rusqlite), WAL mode
- **Frontend:** React 19, TypeScript, Tailwind CSS 4, Vite, React Router
- **EPUB rendering:** foliate-js (vendored in `/public/foliate-js/` — edit in place, see its `LANTERN.md`)
- **i18n:** i18next + react-i18next (`src/i18n/en.json`, `src/i18n/zh.json`)
- **Icons:** Phosphor, imported only through `src/components/icons.ts` (thin ink lines, one weight; `AiMark` is the assistant's mark, not sparkles)
- **CI:** GitHub Actions — `ci.yaml` (pushes to `main`, PRs and the merge queue), `queue.yml` (slow Linux/Windows/Android checks, merge queue only; GitHub Mac CI is paused with `MAC_CI_ENABLED` off, daily macOS builds/headless tests run locally in isolated worktrees via `mac-ci-turn`, and real-window UI tests are run by hand in a Tart VM), `release.yml` & `ios-testflight.yml` (tag-triggered cloud builds/signing for all four platforms, unaffected by `MAC_CI_ENABLED`), `release-tag.yml` (one-click release: tags on GitHub, then runs `release.yml`)

## Project Layout

```
src/                    # React frontend
  pages/                # Home, Reader, BookDetails, FlashcardReview (+ per-page subdirs; 词卷 Quiz pages are withdrawn to the `feature/word-quiz` branch)
  components/           # UI components
    ui/                 # Primitives: Button, Input, Select, Slider, Toggle
    settings/           # Settings modal sections (one per tab)
  hooks/                # Custom hooks (useSettings, useBooks, useAiChat, etc.)
  i18n/                 # Translation JSON files
src-tauri/              # Rust backend
  src/commands/         # Tauri command modules
  src/sync/             # iCloud event-log sync engine
  src/mcp/              # MCP server
  src/ai/               # AI provider implementations
  migrations/           # SQL schema files (versioned)
docs/
  features/             # Feature specs (product-level)
    archive/            # Shipped feature specs
  impls/                # Implementation plans (code-level, with Figma design prompts)
    archive/            # Shipped implementation plans
  guide/                # Implementation guides
    archive/            # Completed guides
  roadmap/              # Milestone plans
    archive/            # Completed milestones
```

## Workflow

- **Planning:** For non-trivial features, the planning thread writes its handoff (order, dependencies, what can run in parallel) to the project folder `/mnt/project-files/<topic>/`; the implementation PR leaves a short `docs/impls/<feature-name>.md` only when the design needs explaining later. Figma prompts only when maple asks for them.
- **Feature specs** live in `docs/features/` — these are product-level; don't modify them during implementation.
- **Commits:** a branch and a PR through the merge queue — see `AGENTS.md`.
- **Backend tests:** Write unit tests for new backend commands before moving to frontend.
- **Cargo.lock:** Run `cargo check` after version bumps to sync `Cargo.lock` before committing.
- **Version bumps & releases:** Tag with `v` prefix — push it from maple's Mac or run `release-tag.yml` — only after maple confirms in words (see `AGENTS.md` → Commits & Releases).
- **Pre-release health check:** Before every `/release`, run a repo-wide health check (stale branches, outdated docs, dangling references; prune the issue ledger) and report only the conclusions to the user.

## Skills (slash commands)

- `/release` — Bump version, tag, push, wait for CI, publish GitHub release with notes
- `/feature` — Create, list, or manage feature specs (`docs/features/`) and GitHub issues
- `/bug` — Report, list, or manage bug reports as GitHub issues
- `/ship` — Commit, open a PR, enable auto-merge so the merge queue lands it (every change goes this way — see `AGENTS.md`)

## Conventions

- Settings are stored as key-value pairs in SQLite (`settings` table). Use `useSettings` hook on frontend, `commands/settings.rs` on backend.
- Sensitive data (API keys, OAuth tokens) goes in `secrets.db`, never `lantern.db`. `secrets.db`
  itself never enters the sync container — that container is browsable in Files.app
  (`NSUbiquitousContainerIsDocumentScopePublic`), so no credential belongs in it, encrypted or
  not. **Credentials sync only through an end-to-end encrypted record store**
  (`src-tauri/src/credential_sync.rs`, `docs/impls/credential-sync.md`): today iCloud Keychain
  synchronizable items on Apple platforms; the WebDAV store (planned) uploads only ciphertext
  under a sync key that never leaves the user's devices. Locally they still live in `secrets.db`.
  OAuth tokens never sync. Do not add a credential-bearing column, file, or sync event to
  `lantern.db`, and never put a credential in the library sync folder in plaintext.
- All user-facing strings must use i18n keys — never hardcode English text in components.
- **UI rules** (type scale, settings rows, light/dark scopes) are in [`.claude/rules/ui.md`](.claude/rules/ui.md). Claude Code loads it when it reads frontend files; read it before changing anything a reader sees.
- AI streaming uses per-request event channels via Tauri event emitter.
