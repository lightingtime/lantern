# Verification cadence

> **Current Mac CI & release policy (2026-12-09):**
> 1. **Daily development & merges:** run incremental builds and headless unit tests locally in parallel isolated worktrees via `mac-ci-turn` (1–5 min, zero external downloads, never steal foreground focus), then push PRs through GitHub Linux/Windows fast checks (`CI ok` + `Queue ok`, with `MAC_CI_ENABLED` off by default → 0 GitHub Mac CI) and auto-merge to `main`.
> 2. **Real-window macOS UI tests:** run by hand in a Tart macOS VM only, never on the Mac's own desktop. No CI job runs them on macOS now.
> 3. **Official releases:** always tag on GitHub (`release-tag.yml` → `release.yml` / `ios-testflight.yml`) so GitHub Actions builds, signs, notarizes, and packages all four platforms in the cloud — never build release packages locally. Legacy `macci` self-hosted runners are decommissioned.

Adopted 2026-12-03. Every pull request runs the cheap checks and merges when they pass. The
expensive checks (real-OS end-to-end runs, performance comparisons) run once per batch of 3 to 5 merges (Windows/Linux while `MAC_CI_ENABLED` is off). High-risk changes still pass the
expensive checks that cover them before they merge.

Why: across 11-30 to 12-03, `ci.yaml` took a median 5 minutes, but waiting for every check on
a pull request took a median 11 minutes and 36 to 63 minutes for the slowest quarter, almost
all of it macOS runner queueing (31 min at p75, 131 min max). 74 macOS jobs never got a runner
at all and failed. Most end-to-end failures were asset downloads or missing runners; few were
product bugs.

## Every pull request

Merge when these are green:

| Check | Where |
| --- | --- |
| `ci.yaml`: typecheck, lint, unit tests, build, browser smoke (both layouts), clippy, `cargo test`, large sync log tests, `npm audit` of what ships, doc links | Linux |
| `dependency-audit.yml` (when a lock file changes): `cargo audit --deny warnings` and the full `npm audit`, exceptions only from `src-tauri/.cargo/audit.toml`; also weekly and on `main`, where a red run opens an issue | Linux |
| Reader marks gate (count budgets, when `src/pages/reader/**` etc. change) | Linux |
| Android compile check (where its paths apply) | Linux |
| Local checks by the author (typecheck, lint, full unit suites on the final commit) and a review of the diff by someone other than the author (`CLAUDE.md` § Working rules) | — |
| UI changes: the writing thread screenshots the 2–3 most changed screens (fixed window, data, language and scheme) and compares them with the approved mockup through the `ui-check` agent before review. A new style that needs maple's call gets numbered before/after pictures instead | thread container |

The end-to-end workflows no longer run on the pull request: they run once in the merge queue
(next section). To see one early, dispatch it on the branch (`workflow_dispatch`).

## Test builds

A build made to try something is called a test build, so that nobody takes it for the released app.

| Where | Name |
| --- | --- |
| Mac: Finder, Spotlight, Dock, file name | `Lantern 测试版 <version> (<build>)` |
| iPhone Home Screen, which cuts long names | `测试版 <version>` |
| Settings → About, everywhere | `Lantern 测试版 <version> (<build>)` |
| Released app, TestFlight included | `Lantern` |

`<build>` is the number of commits up to the one it was built from, so the higher number is the newer
build (in a shallow clone it is the short commit hash).

- **Build with `npm run tauri build -- …`**, `npm run tauri ios build -- …` or `npm run package`.
  `scripts/tauri.mjs` adds the name by itself. `npx tauri build` outside GitHub Actions stops with a
  message, so an unnamed build cannot happen by accident. So does `tauri bundle`, which would wrap a
  binary built earlier under another identifier: run the whole build again instead.
- **A test build never updates itself.** Checking for updates always answers "up to date".
- **On the Mac it is an app of its own:** identifier `com.klaragraff.lantern.test`, an empty library in
  its own data folder of that name (`com.klaragraff.lantern-dev` with `--debug`), no iCloud container,
  no iCloud Keychain, no file associations, and its own entry (`lantern-test`) when it is added to
  Claude Code or Codex. It never moves, copies or opens the released app's library. To try opening a
  book from Finder, use the e2e build (`e2e-open-with.yml`).
- **A build made before this rule, and any Windows or Linux build without `--debug`,** still uses the
  released app's data folder. Open those only in a VM or with a `HOME` of their own.
- **iPhone:** a local build has the released app's identifier, so it installs *over* the released app
  and works on its data (a `--debug` one shows an empty library instead, in the same container).
  Never put one on maple's iPhone without maple's own yes; use the Simulator. A separate App ID,
  which would let the two sit side by side, is a later option.
- **TestFlight** hands out the build that is released, so it keeps the plain name. Tell builds apart
  by the version and build number the TestFlight app shows for Lantern.
- **Clean up when the test ends.** Whoever made the build deletes the `.app`, the `.dmg`, installed
  copies, the build directory and its data folder (`~/Library/Application Support/com.klaragraff.lantern.test`,
  never the one without `.test`), for good rather than into the Trash. Delete only what is named
  测试版 or what you know you built; ask about anything else. A new build removes the earlier test
  bundles in its own target directory.
- **Releases:** `scripts/check-release-app.sh`, called by `release.yml`, `android-build.yml` and
  `ios-testflight.yml`, fails a release that is a test build. `release-app-check.yml` proves that on
  real Mac, Windows and iPhone Simulator builds, publishing nothing; it runs when these scripts
  change, or by hand.
- **A draft from a `release.yml` rehearsal keeps the plain name**, because it is a release build under
  another tag. Never hand one to maple as a test build and never open one on maple's own account: it
  opens the real library, and nothing in its name tells it apart.
- A local Android test build has the name in About and the updater off, but the launcher still says
  Lantern.

## Merge queue

Adopted 2026-12-06, when the repository moved to the `OA-Creation` organisation (GitHub offers
merge queues to organisation-owned public repositories). Before it, every merge of `main` into a
pull request re-ran its checks, and the Mac runners were full of re-runs of the same code.

- **On the pull request:** the fast Linux checks above. `ci.yaml` ends in one job, **CI ok**.
- **In the queue** (`queue.yml`, event `merge_group`): GitHub tests main + the pull requests
  ahead + this one, once. `ci.yaml` runs again, and `queue.yml` runs the slow checks whose paths
  the group changes, plus the docs guard every time. `.github/ci-paths/<check>.txt` lists each check's paths (the ones it used to
  have under `pull_request:`); `.github/scripts/queue-select.py` matches them. It ends in one
  job, **Queue ok**.
- **Required checks** are only `CI ok` and `Queue ok`. A workflow skipped by `paths:` reports
  nothing and would leave a required check "Pending" forever; a job skipped by `if:` counts as
  passed. So each workflow that gates the queue has one always-running summary job, and the
  path choice happens inside it.
- **Merging:** enable auto-merge (web: "Merge when ready"; REST: `PUT
  repos/OA-Creation/lantern/pulls/<n>/ccr/auto_merge -f merge_method=squash` from a Claude
  session). The pull request enters the queue once its own checks pass and lands when the
  queue run passes. A red queue run takes it out of the queue; fix and enable auto-merge again.
  Direct pushes to `main` are refused by the `protect-main` ruleset.
- **Adding a slow check:** give the workflow `workflow_call:` (no `pull_request:`), add its
  paths to `.github/ci-paths/<check>.txt`, and a job for it in `queue.yml`, including under
  `queue-ok.needs`. A Linux check that also runs on the pull request repeats the same list under
  `on.pull_request.paths` (GitHub can't read paths from a file); `scripts/check-ci-paths.mjs`
  (in `npm run lint`) fails when the two differ, or a list has no queue job.
- **Catching up with main:** don't. The queue already tests each PR on top of the latest main
  and the PRs ahead of it, so merging main into a PR only re-runs its checks. Merge main only
  to resolve a real conflict. A PR that only merged main or only changed docs picks no slow
  check in the queue (its changed files match none of the lists).
- **Window checks run after the merge.** `e2e-window-chrome`, `e2e-window-zoom`, `e2e-ios-sim`,
  `e2e-pages`, `e2e-dock-morph`, `e2e-pregloss`, `e2e-weave` and `e2e-images` wait for a Mac
  (20 to 60 minutes on GitHub's shared ones, 2026-12-07) and one stuck job held every pull
  request behind it, so `queue-select.py` leaves them out of a group (`AFTER_MERGE`) and the
  batch runs them on `main`. Their path lists stay, so a hand start on a branch still works,
  and the high-risk changes below still run the one that covers them before merging.
- **Dead queue runs are cancelled by `queue-janitor.yml`** (every 10 minutes and whenever CI
  starts): a group superseded by a newer group of the same pull request, and the runs of a pull
  request that is no longer open. The newest group of an open pull request is never touched,
  since cancelling it would take the pull request out of the queue.
- **Where the Mac checks run:** Legacy `macci` self-hosted runners are
  decommissioned, and all automated GitHub Actions macOS/iOS CI jobs (both
  self-hosted and GitHub-hosted `macos-*`) are currently **paused** unless the
  repository variable `MAC_CI_ENABLED` is `true` (unset/false skips every
  macOS/iOS job cleanly in `queue.yml`, `batch-verify.yml`,
  `release-candidate.yml`, `warm-caches.yml`, `e2e-sync-interop.yml`, and each
  mixed workflow while keeping Windows, Linux, and Android jobs running). Daily
  macOS builds and headless tests run locally in isolated worktrees via
  `mac-ci-turn` without stealing foreground focus; real-window UI tests are run
  by hand in a Tart VM; official releases (`release-tag.yml` / `release.yml` /
  `ios-testflight.yml` `upload` and `distribute`) remain on GitHub Actions and
  are unaffected by `MAC_CI_ENABLED`. When `MAC_CI_ENABLED=true`, `mac-route.yml`
  and `docs/guide/mac-runner.md` govern runner selection.
  `mac-route.yml` picks the Mac when its switch says `self` (`MAC_RUNNER` for builds,
  `MAC_RUNNER_WINDOWS` for checks that open a window), its health probe passed within the hour,
  and its lane is not backed up (no more than one job per lane slot already queued or running
  here: window lane 1, build lane 2). `queue-select.py` can cap how many of one queue group's checks go to the Mac
  (`MAC_LANES`; on 2026-12-06 GitHub's Macs were starved, so for now all of them do) and
  passes `mac_want: hosted` to the rest. This is the usual self-hosted-with-fallback pattern
  (a router job ahead of `runs-on`); GitHub has no built-in fallback.

## Batches

`batch-verify.yml` runs every macOS, Windows and iOS Simulator end-to-end workflow, the UI
latency before/after, the AI context scenarios answered by a real model (`ai-eval-live.yml`:
no "context not provided" answer, no spoiler leak, keyword hits ≥ 90%; skipped with a notice
without the `LANTERN_EVAL_KEY` secret), and the Linux perf probes on both ends of the batch. Only the
after side's perf budgets gate the batch: the before side (`baseline: true`) is the
last batch's commit, which may have been red, and its misses only warn.

The window checks (window zoom, window chrome, iOS Simulator, pages, dock morph, pregloss,
weave, images) run here, not in the merge queue (see Merge queue). Mac jobs carry short
`timeout-minutes` (window zoom 25, window chrome 30, iOS Simulator 45) so a hung one fails fast.
The macOS halves of the six real-window checks (dock-morph, images, pages, pregloss, weave,
window chrome) run together in `e2e-mac-windows.yml`: one build that carries all three
in-page drivers, one GitHub Mac, the checks one after another; each check's own workflow
still runs both halves when dispatched or when a pull request touches it. The open-with
check (`e2e-open-with.yml`) keeps its macOS half in its own job: it opens books with
`open -a`, which needs an app bundle, and that shared build makes only the bare binary.

- **Size:** trigger it once **3 commits** have landed on `main` since the last green batch.
  The nightly schedule (01:30 UTC) catches anything smaller. Do not let more than **5**
  unverified commits pile up: at 5, hold further merges until the batch result is in.
  Commits pushed straight to `main` count the same as merged pull requests.
- **Who:** nobody has to. `batch-verify.yml` runs on every push to `main` and goes past
  its first job once 3 commits have landed since the last green batch and since the last
  batch attempt, so a red batch is retried every 3 commits rather than on every push. The
  nightly run (01:30 UTC) takes anything smaller. A manual dispatch on `main` always runs.
  Baselines come from the run history; no tag is involved.
- **Only on `main`.** Dispatched on any other branch, `batch-verify.yml` stops at its first
  job: a whole batch on a pull request's branch holds the macOS queue for every other pull
  request (2026-12-04). On a branch, dispatch the single workflow you need.
- **Performance:** compare the two perf runs probe by probe. Count metrics (calls, Ranges,
  rows) must not grow. For times, a regression is slower by more than 5% and more than the
  baseline's own spread, confirmed by a second round (same standard as 2026-12-02). Measure
  on Linux first; go to the Mac only for what Linux cannot measure.
- **Mac (L3):** one handoff per batch, not per pull request. Checks that take the foreground
  run inside a Tart VM, never on its desktop. For timing on the Mac: on mains power, no other build running, lid open and
  screen unlocked, discard a round with an obvious outlier (such as a first load far above
  normal), alternate before/after, several rounds, take the median.
- **Release:** the commit a release is tagged from must pass `release-candidate.yml`, which runs the same end-to-end rows plus the sync rows.

**A green batch may have tested nothing.** A `batch-verify.yml` run that stops at its first job
(fewer than 3 commits since the last green batch or the last attempt) also ends in success, even
right after a red one. Before calling `main` verified, check that the run's end-to-end jobs ran.
Look at the nightly `android-smoke.yml` run every morning and before a release: most pull
requests never run it, and from 2026-12-20 it was red two nights running before anyone noticed.

## Caches

The repository has 10 GB of Actions cache. Past that GitHub deletes the entries used longest
ago, and the batch-only ones (Windows, iOS) go first: on 2026-12-06 main's Windows Rust cache
was gone an hour after it was saved, because pull requests were saving ~7 GB an hour of copies
only they could read. So:

- **Only `main` saves a big cache** (Rust targets, the emulator, installers): `save-if` on
  `main` and on GitHub's runners (`runner.environment == 'github-hosted'`; the Mac runner's
  copies never matched again). A pull request reads `main`'s copy. A workflow that never runs
  on `main` reads a cache another workflow saves there (`warm-caches.yml`, ci.yaml's
  `backend`, android-build.yml) instead of keeping its own.
- Repeated downloads are cached (key = OS + lock-file hash, with `restore-keys`). Changing a cache setup: run the workflow twice and put the second run's cache-hit line and timing in the PR (the queue or batch run can be the second one).
- Cache only what the job reuses and cannot fetch quickly: no host test binary in the iOS
  cache, crates only for the batch's release perf build, the Android AVD and snapshot but not
  the system image Google serves.
- `cache-report.yml` lists the cache by size (daily, on workflow PRs, by hand) and warns past
  9 GB. Check it when you add a cache.

## Nightly sync between devices

`e2e-sync-interop.yml` runs every night on `main` (02:17 UTC) and by hand; a pull request
runs it only when it changes the check itself. Real windows on both platforms: a Mac exports,
two Windows devices sign in to a WebDAV drive through the settings form and sync each other
plus the Mac's import, and the Mac imports the merged Windows export. The drive is a local
dufs over HTTPS every time, and the 坚果云 test account as well when the secrets
`LANTERN_NUTSTORE_USER` / `LANTERN_NUTSTORE_PASSWORD` are set (a fresh folder under
`lantern-ci/`, deleted afterwards; about a hundred requests a run against the free plan's 600
per 30 minutes). A red night is read like a red batch, below.

## When a batch fails

1. **Read the log first.** If the failing test lines up with the files one commit changed,
   that is the culprit; no bisecting.
2. **Otherwise bisect.** With 3 to 5 commits that is at most 3 rounds. Push a temporary branch
   at the middle commit and dispatch only the failing workflow on it (on Linux if it
   reproduces there).
3. **Fix or revert.** Fix forward if it takes under an hour; otherwise revert that commit so
   `main` is back to passing, and fix it separately.
4. **Flaky:** if a rerun of the same commit passes, file it as a flaky test and fix it
   separately; it is not a regression. A second flake of the same test within a week means
   fixing or rewriting that test now.
5. While a batch is red, high-risk changes do not merge. Other changes may, and count toward
   the next batch.

## High-risk changes: verify before merging

Every pull request is reviewed by someone other than its author. High-risk changes — sync and sharing, migrations, backup/restore, import/export, deletion, credentials/privacy, signing and releases, test thresholds or CI — get a separate high-effort review, and whoever queues it reads the whole diff first. The merge queue runs the end-to-end workflows whose paths the
change touches before it lands; their `paths:` lists include the high-risk paths. Where none
does, dispatch the one or two workflows that cover the change on the branch before enabling
auto-merge, not `batch-verify.yml`, which runs on `main` only.

| Change | Why it cannot wait for a batch |
| --- | --- |
| Sync format, version gate, log/snapshot limits (`src-tauri/src/sync/`) | Other devices read what it writes to iCloud or WebDAV; reverting the code does not take back data already written. |
| Database migrations (`src-tauri/migrations/`) | One-way changes to users' databases; no rollback code during the testing stage. |
| Release, updater, signing, version numbers (`release.yml`, updater config, `ios-testflight.yml`, `project.yml`) | A shipped version cannot be recalled and its number is burned. |
| Write lock, background job scheduling, concurrency limits | Timing-dependent failures that come and go; inside a batch they make bisecting unreliable. |
| Import/export, backup/restore, data directory moves | A bug here loses user data. |
| Credentials (`secrets.db`) | Reverting does not undo a leak. |
| Code only compiled on macOS, Windows or iOS | The per-PR Linux CI never compiles it, so a batch finds a broken build late. |
