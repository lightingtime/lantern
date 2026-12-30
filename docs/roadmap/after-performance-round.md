# Left over from the 2026-12 performance round

**Status:** in progress (as of 2026-12-16 / `v4.2.0`: items 1 [first half], 2, 8 and 9 are done; item 6 is partially mitigated; item 3 is done (2026-12-22); items 1 [second half], 4, 5 and 7 remain deferred). Each item below was found during the performance round ([review](../reviews/archive/performance-architecture-review-2026-12-02.md)) and deliberately left out of v4.0.0. Each entry says what the problem is, when it becomes worth doing, and where the evidence is. There is no implementation plan here on purpose: plan an item when it is picked up, from the data that exists then. Snapshot chunking has its own page: [sync-snapshot-chunking.md](sync-snapshot-chunking.md). Where maple decides otherwise after the round's summary, that decision wins.

Evidence paths below are in the project folder `/mnt/project-files/perf-review-2026-12-01/` (`执行包.md` is the work-package book, `results/` the per-package results).

## Sync

### 1. Sync clock: persist it, then follow other devices

**Status:** first half (**persist the clock**) shipped in #262 (`_sync_clock`, migration 090; end-to-end tests added in #520); second half (**follow other devices**) remains deferred with [snapshot chunking](sync-snapshot-chunking.md).

**Problem.** Each process keeps its logical clock in memory only. The app and `lantern mcp` share one device id but each has its own clock, so two writes to the same field of the same row in the same millisecond, one from each process, get an identical (timestamp, device) pair. The merge treats an identical pair as already applied, so this device keeps the later write and other devices keep the earlier one, and they never converge. Two rarer cases of "a later write gets a smaller timestamp": the wall clock is set back after a restart, and a peer's clock runs well ahead.

**Order.** Do it in two halves. First **persist the clock**: when a timestamp is taken under the write lock, raise it above the highest one stored in the database. That half does not change how devices settle conflicts and can ship on its own; it is the first item to do after v4.0.0. The second half, **follow other devices' time** during replay, changes conflict resolution and belongs with the snapshot-chunking work.

**When.** First half: done (#262). Second half: together with [snapshot chunking](sync-snapshot-chunking.md).

**Evidence.** `执行包.md` package 9 ruling and package 12 ruling (independent review finding); `results/9.md` "剩下的墙上时钟"; `results/12-4-5.md`.

### 2. iOS: stop a large upload between batches when going to background

**Status:** done (#520; `flush_outbox` takes and releases `lifecycle::gate().permit()` per batch; `spawn_flush_worker` and `watcher` no longer hold an outer permit across the whole drain).

**Problem.** The flush thread and the tick hold the lifecycle permit (`lifecycle::gate().permit()`) around a whole outbox drain. Since package 10 a large drain is many batches with compactions in between, while iOS gives the app about 2 seconds after it goes to background. The batch boundaries are natural stopping points; the permit should be taken per batch. Old behaviour, not caused by the batching.

**When.** Done.

**Evidence.** `results/10.md` "记下没做"; `执行包.md` package 10, follow-up item 4.

## Background work

### 3. Remaining background work into the one queue (package 6b, step 1)

**Status:** done. `background_jobs.rs` now queues `Conversion` and `TextPrepare` too (launch resume re-queues `'pending'`/`'preparing'` books through the queue), and since 2026-12-22 `Coverage`, `Thumbnail` and `ThumbnailScan`: `coverage.rs` and `thumbs.rs` no longer start their own threads.

**Problem.** Index builds and difficulty counts go through `background_jobs.rs`; conversion, text preparation, coverage and thumbnail backfill still start their own threads. One entry point would mean fewer threads competing for the CPU, the read connections and the write lock. The "resume on launch" of conversion and text preparation must survive the move: it is a data-safety path.

**When.** After v4.0.0. Stronger case if the 0.4–0.9 s main-thread waits left on Windows turn out to fall in import or conversion (see item 6).

**Evidence.** `执行包.md` package 6b, "12-03 的安排和判闸"; `results/6a.md`.

### 4. Raise the job limit from 3 to 4

**Status:** deferred (`READ_POOL_SIZE` remains 4 and `limit_for_cores` still caps at 3; waiting on Mac real-window `read_pool_waits` data).

**Problem.** The queue runs `min(READ_POOL_SIZE − 1, max(2, cores − 2))` jobs, so at most 3 even on an 18-core Mac; on 4 cores the background total roughly doubled (accepted in exchange for the foreground no longer stalling). Going to 4 needs a fifth read connection or a measured reason that the foreground still finds a free one.

**When.** Only with Mac numbers: the pre-release real-window check measures `read_pool_waits` for the foreground at limit 3; decide from that.

**Evidence.** `results/6a.md` "规划线程裁定后"; `执行包.md` package 12 item 7.

### 5. Foreground-first write lock, without polling

**Status:** deferred (`ConnMutex::yield_to_waiters` still uses 200 µs polling; revisit only if foreground write stalls remain after items 3 and 6).

**Problem.** Letting a background worker take the write lock only when no foreground writer is waiting improved foreground p99 in the cloud (56 → 48 ms), but on the Windows runner it made the background 25–57% slower, so it was taken out of #219 (patch: `results/6a-foreground-first.patch`). The likely cause (unverified): workers polled for the lock and were not counted as waiters, so a run of short transactions could keep one out for the full 100 ms. A version that counts foreground and background waiters separately and does not poll might keep the gain without the cost.

**When.** If foreground writes during background work still show up as a problem after item 3.

**Evidence.** `results/6a.md`; `results/3.md` "补充四".

### 6. Main thread blocked 0.4–0.9 s during a forced index rebuild

**Status:** partially mitigated (#495–#499 moved 11 hot commands off the main thread via `#[tauri::command(async)]`, and `force_reindex` already batches writes with `WRITE_BATCH = 200` + `yield_to_waiters`; however, ~25 synchronous write commands including `set_setting`, `add_highlight`, `add_vocab_word` and `save_note` still run on the main thread, and the lock-site probe audit during forced rebuild remains open).

**Problem.** In the Windows real-window check, every main-thread ping over 100 ms fell while forced rebuilds (`ai_reindex_book`) were running, none during the difficulty-only stretch. Some command that still runs on the main thread waits for the write lock there. Find which one, and how long a forced rebuild holds the lock at most (the lock-site probe in `scripts/perf` can report it).

**When.** After v4.0.0. In real use a forced rebuild is one book at a time, by hand, so this is milder than the check's 50 at once.

**Evidence.** `results/6a.md` "慢的 ping 落在哪一段".

### 7. Lower the priority of background threads and the OCR processes (package 6b, step 2)

**Status:** deferred (worker threads in `background_jobs.rs` and OCR child processes in `commands/ocr/backend.rs` still run at default priority; waiting on Mac real-window import-during-page-turn measurements).

**Problem.** Worker threads and OCR processes (up to 4 on a Mac) run at normal priority and could compete with the reader for performance cores. Platform-specific code for macOS and Windows, with only a theoretical gain so far. On the 4-core Windows runner, page turns during a 50-book import had no frame over 50 ms, before or after the queue; so Windows does not justify it.

**When.** Only if the Mac real-window check (page turns during a 50-book import, compared with page turns without one) shows frames over 50 ms that the import causes.

**Evidence.** `执行包.md` package 6b; `results/6a.md`; `0C-Mac真窗口-性能项.md`.

## Code and settings

### 8. Remove the two fallback switches

**Status:** done (#519, merged 2026-12-14). Both `reader_incremental_decorations` and `ai_reuse_paid_results`, together with the fallback-only branches kept for them, were removed with zero related issue reports (a leftover `ai_reuse_paid_results = "false"` row in existing databases is ignored, covered by regression tests in `src-tauri/src/ai/grounding/paid.rs`; the whole-style chapter repaint path stays).

**Problem.** `reader_incremental_decorations` (whole-chapter repaint instead of incremental decorations) and `ai_reuse_paid_results` (no reuse of paid AI results) exist only as a way back if the new paths misbehave. Each keeps a second code path alive.

**When.** Done (#519). (Originally scheduled for two weeks after v4.0.0's 2026-12-07 release; landed early on 2026-12-14 with no related reports before or since.)

**Evidence.** `执行包.md` package 12, "两个兜底开关什么时候删".

### 9. Seven settings writes that do not broadcast

**Status:** done (#516). All seven previously unbroadcasted global settings writes now broadcast `settings-changed` (via shared `saveSetting` in `src/hooks/useSettings.ts` and explicit broadcast in `useCellularDownloadConsent.tsx`, verified by `tests/settings-changed-broadcast.test.ts`); no long-lived settings cache was added.

**Problem.** Seven places write a setting without the `settings-changed` broadcast (among them the command palette's theme, the updater, language and reading statistics; the full list is in the evidence below). Any screen holding the old value stays stale, and it is what kept package 7 from adding a long-lived settings cache. The recommended half: route every settings write through the one entry point that broadcasts. A long-lived settings cache is not recommended: it would only save a few cheap startup calls.

**When.** Done (#516).

**Evidence.** `results/7.md` "停手、未改的取设置处"; `执行包.md` "攒给 maple 的事".
