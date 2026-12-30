# Mac CI & self-hosted runner guide

> **Current state (2026-12-09):** The legacy `macci` self-hosted GitHub Actions
> runners have been decommissioned, and all automated GitHub Mac CI jobs (both
> self-hosted and GitHub-hosted `macos-*`) are **paused** behind the repository
> variable `MAC_CI_ENABLED` (unset/false by default).

## Current operating rules (2026-12-09)

1. **Daily development & merges:** work in parallel isolated local worktrees and
   run incremental builds + headless unit tests locally through `mac-ci-turn`
   (1–5 minutes, zero external downloads, never steal foreground focus), then
   push a PR and auto-merge to `main` once GitHub's Linux/Windows fast checks
   (`CI ok`, `Queue ok`, with 0 GitHub Mac CI) are green.
2. **Real-window macOS UI tests:** run by hand in a Tart macOS VM only, never on
   the Mac's own desktop. No CI job runs them on macOS now.
3. **Official releases:** always triggered via a Git tag on GitHub Actions
   (`release-tag.yml` → `release.yml` / `ios-testflight.yml`) to build, sign,
   notarize, and package all four platforms (macOS, Windows, Android, iOS
   TestFlight) in the cloud — never build release artifacts locally. These
   release/upload workflows (`release-tag.yml`, `release.yml`,
   `ios-testflight.yml` `upload`/`distribute`, plus manual diagnostic/OCR
   workflows `notary-check.yml`, `notary-probe.yml`, `ocr-runtime.yml`) are
   **not** gated by `MAC_CI_ENABLED`.

---

## Historical architecture (when `MAC_CI_ENABLED=true` & legacy `macci` runner)

The sections below document the routing and guard architecture that runs when
`MAC_CI_ENABLED=true` (kept intact so switching to Tart VM runners later only
needs flipping the variable and updating runner labels).

### Previous active routing (when `MAC_CI_ENABLED=true`)

Lantern's macOS checks are split by whether they open a window:

- **No window** (`https-tls`, `cover-decode`, `icons-check`,
  `e2e-backup-restore`): maple's Mac, build lane. Their `route` job passes
  `want: ${{ vars.MAC_RUNNER }}` and `label: lantern-mac-build`, so they run
  beside one window job of any repository, on half the cores.
- **A window or the simulator** (`e2e-pages`, `e2e-images`, `e2e-dock-morph`,
  `e2e-pregloss`, `e2e-weave`, `e2e-window-chrome`, `e2e-window-zoom`,
  `e2e-ios-sim`): maple's Mac, window lane, when `MAC_RUNNER_WINDOWS` is
  `self`; `label: lantern-mac-window`. `e2e-pages`, `e2e-dock-morph` and
  `e2e-pregloss` did not paint there on 2026-12-04 and have not passed there
  since; if they fail on the lane, send them back with `want: hosted`. They went to GitHub's Macs on
  2026-12-04 because the window did not paint in the Mac CI account (see
  below); on 2026-12-06 `e2e-window-zoom` and `e2e-window-chrome` passed there.
- Either lane overflows to GitHub's `macos-latest`: `mac-route.yml` sends a job
  there when its lane already has more than a lane's worth queued or running,
  and `queue-select.py` can cap how many of a merge-queue group's checks go to
  the Mac (`MAC_LANES`; for now every one does, as GitHub's Macs were starved
  on 2026-12-06). `e2e-mac-windows`, `e2e-open-with`,
  `e2e-sync-interop` and `transfer-memory-ios-sim` still run on GitHub's Macs
  only (not yet tried on the Mac).

History, same day: with one exclusive job at a time for three repositories
about thirty Lantern runs queued on the Mac for most of a day, so at 14:30
everything went to GitHub's Macs. Those take five macOS jobs at a time for the
whole account, and by 18:55 pull requests had waited over two hours; the Mac
had its two lanes by then, so the windowless checks came back. What GitHub
cannot do (L3 in the verification rules) goes to the Mac by hand, through
`mac-ci-turn`.

## How a job decides where to run

Every workflow with a macOS check (`e2e-*`, `cover-decode`, `https-tls`,
`icons-check`) starts with a `route` job (`mac-route.yml`, a few seconds on
Ubuntu) and its macOS job takes `runs-on` from it. The route picks maple's Mac,
`[self-hosted, macOS, ARM64, lantern-mac]`, when all of these hold, and
GitHub's `macos-latest` otherwise:

- the repository variable `MAC_RUNNER` is `self` (the manual switch);
- the run is not a pull request from a fork;
- the Mac's last **health probe** passed, no more than 45 minutes ago, and no
  probe has been waiting over 15 minutes for a runner (a probe nobody picks up
  means the Mac is off, asleep or logged out);
- the job's lane is not backed up: no more than `lane_size` (window 1, build 2)
  of this repository's jobs on the label are already queued or running. A job
  beyond that would wait a whole check on the Mac, which is longer than a
  GitHub Mac usually takes to start, so it goes to GitHub's.

The health probe is `mac-health.yml`: every 15 minutes (GitHub's schedule, which can run hours late) and whenever CI starts (`mac-health-kick.yml`), on the Mac, it downloads
an action archive from GitHub and passes if it arrives at a usable speed. It
takes no place in the queue, so it runs beside whatever has the Mac. A bad link
(2026-12-04: about 10 KB/s for an hour, every job failing in "Set up job"), a
Mac that is asleep, or a runner busy for over an hour all send the next jobs to
GitHub; the first good probe brings them back. Nobody has to flip a variable.
With no probe on record yet, the variable alone decides.

The checks that open a window follow `MAC_RUNNER_WINDOWS` instead of
`MAC_RUNNER`. On 2026-12-04, in the Mac CI account (a background login
session), the app's window often never painted: the page's scripts ran but the
window stayed blank, and anything that waited for a frame timed out (seen in
`e2e-pages`, `e2e-dock-morph` and `e2e-pregloss`), so they were sent to
GitHub's Macs. On 2026-12-06, with the account logged in after setup.sh's
lanes, `e2e-window-zoom` and `e2e-window-chrome` passed on the window lane, and
the switch came back. If windows stop painting again, set
`MAC_RUNNER_WINDOWS` to `hosted`: nothing else has to change.
The line `web content process terminated` at the top of the app's output is
there in good runs too and is not the cause.
Retina screenshots are shrunk
before upload either way (`scripts/mac-runner/shrink-shots.sh`).

Release, TestFlight, notarisation, OCR-runtime and cache-warming workflows stay
on GitHub's Macs: they sign or publish, and their results must not depend on
this machine.

`MAC_RUNNER=hosted` (`setup.sh stop`, or `gh variable set MAC_RUNNER --body
hosted`) still forces everything to GitHub, for a day the Mac is needed for
something else.

The other repositories that share the Mac each keep their own copy of
`mac-route.yml` (a cross-repository `uses: …@main` would make their pull
requests wait on this repository's merges). Only the health result is shared;
every copy reads it over GitHub's public API. `mac-health.yml` runs here only.
When the route changes, this project tells the others and they update their copy:

```yaml
jobs:
  route:
    uses: ./.github/workflows/mac-route.yml
    with:
      want: ${{ vars.MAC_RUNNER }}
      label: moments-photo-memory-mac
  macos:
    needs: route
    runs-on: ${{ fromJSON(needs.route.outputs.runs-on) }}
```

## What keeps the Mac private

| Layer | Where | What it stops |
|---|---|---|
| Registered to `OA-Creation/lantern` only | GitHub | Any other repository or organisation |
| "Require approval for all external contributors" | repo settings | A fork PR's workflows start only after maple approves |
| `runs-on` sends fork PRs to `macos-latest` | workflows | Fork PRs asking for the Mac through normal workflows |
| Job-started guard (`scripts/mac-runner/guard.sh`, root-owned copy) | the Mac | Any job that is not a push, manual run, schedule, merge-queue run, or same-repo PR, even if a PR edited the workflow. The guard knows its repository by GitHub's number for it (`REPO_ID`, looked up by `setup.sh start`), so a rename or a transfer (KlaraGraff → OA-Creation, 2026-12-06) needs no reinstall; `setup.sh start` with no arguments rewrites the guards with the current name |
| Separate standard account `macci`; maple's home `chmod 700` | the Mac | Jobs reading maple's files; no admin, no sudo |
| A place per job in the guard (`/tmp/maple-mac-ci.d`, given back by `release.sh`) | the Mac | Two window tests at once, or more jobs than the Mac can cool, from any of the repositories |

The runner connects out to GitHub; it opens no port and nobody can log in to
the Mac through it. The two test-only credentials (`.lantern-e2e-key`,
`.lantern-webdav-test`) are copied into `macci`'s home, mode 600; nothing
else of maple's is.

## Windows stay off maple's screen

The runners run in `macci`'s own login session (fast user switching,
logged in once and left in the background), started inside Terminal so the
screen-recording and accessibility grants cover the window tests. Test windows
and the dark-mode toggles of `e2e-window-chrome` happen in that session only.
After a reboot the account must be logged in again once.

## Other repositories

The same account serves maple's other projects. Every repository has two
runners in `~macci/runners/`, each registered to that repository only and each
with its own root-owned guard copy:

| Lane | Directory | Labels | For |
|---|---|---|---|
| window | `<owner>_<name>` | `<name>-mac-window`, `<name>-mac`, `maple-mac` | real windows, UI tests, the simulator |
| build | `<owner>_<name>.build` | `<name>-mac-build`, `maple-mac-build` | compiling, unit tests, anything with no window |

A workflow picks the lane with its `runs-on` label and nothing else:

```yaml
runs-on: [self-hosted, moments-photo-memory-mac-build]    # no window
runs-on: [self-hosted, moments-photo-memory-mac-window]   # opens a window
```

`<name>-mac`, the label from before lanes, stays on the window runner, so a
workflow that was not changed behaves as it did. The repositories share
nothing else: no file, no workflow, no data. Each one's own session changes
its workflows, whenever it likes.

## Commands

`bash scripts/mac-runner/setup.sh install|start|stop|status|uninstall [owner/repo ...]`,
run as maple (never with sudo); with no repository it acts on all installed
ones (`install` defaults to lantern). `stop` points the checks back at
GitHub's Macs; `uninstall` with no repository unregisters everything and can
delete the account.

`start` and `status` end with a self-check, one line per fact (✓ / ✗) and a
verdict: the account is logged in, each runner has a process here and is
online on GitHub, `rustc` and `cargo` run under the exact `PATH` a job gets
(the one in the runner's `.env`), and the launcher's own probe could
photograph the screen and drive windows from inside `macci`'s Terminal.
`start` adds whichever of a repository's two runners is missing, starts the
runners that are not up without touching the ones that are, restarts them
only when their configuration changed and no job is running, and reinstalls
the guards every time. If the
script ever stops early it prints the line it stopped at.

## Who runs when

Every job asks the guard for a place on the Mac before its first step. The
rules live in the guard on the Mac, in one place for all repositories.

- **Two jobs at most** run at once on the whole Mac (`setup.sh slots N`
  changes it), **one of them at most in the window lane**: there is one
  screen. A window job and a build job of the same repository run together.
- maple sets how much the Mac takes on with `setup.sh limits`: `slots=N`
  (jobs at once, 1–99, default 2), `cores=half|all|N` (what one job compiles with),
  `busy=PCT|off` and `typing=PCT|off` (the load, as a percentage of the
  cores, from which one job at a time runs: 67, and 33 while he is at the
  keyboard). They apply from the next job on. `builds=N` (1 to 4) is how many
  build-lane runners each repository has, applied by the next `setup.sh
  start`: two windowless jobs of one repository need two runners to run side
  by side. Heat always holds a second job back. Since 2026-12-04 evening the
  Mac (M5 Pro, 18 cores, 64 GB) runs `builds=2 slots=4 cores=6 busy=100
  typing=67`.
- The lane is the runner's, written into its guard when it was installed. A
  job declares nothing.
- **Repositories take turns** within a lane: of the jobs waiting, the one
  whose repository was served longest ago goes first. A repository has one
  runner per lane, so one job per lane waits here and the rest of its queue
  stays on GitHub; fifty queued jobs cannot keep another repository out.
- A waiting window job keeps one place for itself, so builds that keep
  coming cannot shut it out.
- **One job only** while the Mac is busy (load over two thirds of the cores;
  one third while maple is at the keyboard, input in the last five minutes) or
  throttling for heat; the lanes then take turns as well. A job that finds
  the Mac busy with no job running waits up to ten minutes for it to calm
  down, then runs anyway.
- Each job is told to **compile on half the cores**: the guard writes
  `CARGO_BUILD_JOBS`, `MAKEFLAGS`, `CMAKE_BUILD_PARALLEL_LEVEL`,
  `RAYON_NUM_THREADS` and `MAPLE_MAC_CORES` to the job's environment. A tool
  that reads none of them (`xcodebuild`: pass `-jobs "$MAPLE_MAC_CORES"`) is
  not limited.
- **Something heavy run by hand** (a local build, unit test, simulator run, or
  test script) goes through `mac-ci-turn [--build|--window|--alone] [--minutes N] [--wait SECONDS] <command>`,
  ahead of waiting CI jobs and held until the command ends:
  - **Default / `--build`**: takes one `build` place up to `slots` concurrent
    runs (`1`–`99`, default `2`; a queued turn reads `slots` again while it
    waits), so multiple headless builds/tests (or `1`
    window run alongside `slots - 1` builds) run in parallel.
  - **`--window`**: takes the single `window` place (at most 1 globally,
    alongside up to `slots - 1` builds), for real windows and GUI tests
    (inside a Tart VM only), or the simulator.
  - **`--alone`**: takes the whole Mac exclusively (waits for all running work
    to finish and holds off every new run until it ends), for a timing that
    nothing may disturb.
  - **`--minutes N`** (e.g. `mac-ci-turn --minutes 5 npm test`): how long the
    command should take. Turns waiting go in this order: up to 10 minutes, up
    to 30, longer or not said; within each group the Moments repository first
    (known by the `origin` of the directory it is run in), then first come. A
    turn that has waited 30 minutes goes ahead of all that have not, so give a
    long run no `--wait` below that. Split a long test run into short turns
    where it can be split. `MAC_CI_MINUTES=5` in the environment says the same
    and is ignored by a version without `--minutes`, which would take the
    option for the command. `echo 900 > /tmp/maple-mac-ci.d/max-wait` makes
    the limit 15 minutes, `0` restores plain first come, first served, and
    removing the file (or a reboot) restores 30; no password needed.
    `bash scripts/mac-runner/test-turn-order.sh` checks these rules.
  - **On battery** (`pmset -g batt`) no new turn starts, in any mode; what is
    running goes on. A waiting turn says so once, leaves the queue, so it holds
    up nothing, and returns to its old place about 3 seconds after the Mac is
    plugged in. Battery time counts neither for `--wait` (even `--wait 0` waits
    for power) nor for the 30 minutes: otherwise every turn would be past them
    after a long unplugged spell and short runs would lose their lead. No
    battery, a UPS, Linux or an unreadable answer is mains power. `echo run >
    /tmp/maple-mac-ci.d/on-battery` turns the rule off at once, for waiting
    turns too, with no password; removing the file (or a reboot) turns it back
    on. CI jobs (`guard.sh`) and turns started by an older version ignore it.
  - **Changing the rules**: values change through the files above, which are
    read as plain data and never run. New logic means a new
    `/usr/local/bin/mac-ci-turn`, owned by root, and so maple's password:
    logic loaded from a directory a user can write to could be replaced by any
    program of that user.
  - **`--wait SECONDS`** (e.g. `--wait 600`): gives up (exit 75) if no place
    comes free in time.
  - **`--help`** / **`-h`**: prints the usage and exits without queueing.
  Do not wait for "no `Runner.Worker` process" instead: a job
  that is only queueing has one too. On 2026-12-04 a CI job, an `xcodebuild`
  and two test scripts started by hand ran together and macOS put the
  overheating Mac to sleep; the runner was offline for half an hour.
- Xcode UI tests need no one to click "allow": `setup.sh start` turns on
  developer mode, adds `macci` to `_developer` and enables automation mode
  without a prompt.
- `setup.sh start` also keeps the Mac from sleeping on mains power (a
  LaunchAgent holding `caffeinate -s`). Closing the lid still sleeps it.
- **Runners come back by themselves.** A second agent in `macci`'s session
  (`dev.maple.macci.watch`, every two minutes, no password) reopens the
  launcher when a registered runner has no process, at most once in ten
  minutes; `setup.sh stop` silences it until the next `start`. After a
  reboot FileVault allows no automatic login, so `macci` must be logged in
  once by hand (fast user switching); until then the probe waits, and within
  15 minutes every job goes to GitHub's Macs instead of queueing on this one
  (2026-12-08: a power cut ended every runner at 08:19 and none came back
  for eight hours).

A place records the job's `Runner.Worker`. Any waiting job clears a place whose
worker is gone (cancelled, killed, runner restarted) within seconds; a place
with no worker on record expires after 30 minutes. A job that is cancelled
while it waits leaves at once. While it waits, a job logs once a minute whom
it is waiting for (and again whenever the reason changes), who is running,
and how long it has waited.

`scripts/mac-runner/test-guard.sh` runs these rules with stand-in workers in a
throwaway directory; the `Mac runner self-test` workflow runs it on the Mac.

### Checking slot owners

For a recorded PID, the queue reads only the kernel's process name with
`ps -p PID -o stat= -o ucomm=`. It does not use `comm`, which on macOS follows
`argv[0]` and can be an alias or even an argument. A Linux `ps` without
`ucomm` falls back to `comm`. Local turns (including VM boot locks) run under
`bash` (some Linux systems report `mac-ci-turn`). CI jobs use
`Runner.Worker`. The hooks also read parent PIDs to find the worker.

A marker is stale only when the check is certain: `ps` twice finds no such
PID while still seeing the caller (on macOS, a PID over 99999 counts), it
reports a different name, or the process is a zombie (state `Z`: it ended and
its parent has not collected it). If a probe fails, the marker stays and is
checked again later. Reuse by another process with the same name is
indistinguishable until that process exits. Reclaiming a marker never signals
its owner.

The oldest locks have no PID. Setup clears one only when listing processes
succeeds and shows no `Runner.Worker` of the CI user. Otherwise the lock
stays until the guard's 30-minute limit for it. VM capacity accounting still
counts Tart and XPC processes separately from owner checks. The VM limit is
for macOS guests: an XPC process that holds a Linux kernel (`vmlinuz`) open and
no macOS guest file, such as the Claude desktop app's VM, takes no place. A VM
whose system cannot be told takes one.

Run `bash scripts/mac-runner/test-slot-owners.sh` on Linux or macOS to check
reclamation with simulated PIDs and a temporary queue.
