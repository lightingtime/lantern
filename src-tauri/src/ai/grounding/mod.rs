//! Local, rebuildable grounding data for book chat.

pub mod aliases;
pub(crate) mod answer_language;
pub mod chunk;
pub mod context;
pub mod extract;
pub mod index;
pub mod language;
pub mod paid;
pub mod query_rewrite;
pub mod quotes;
#[cfg(test)]
mod rate_limit_bench;
#[cfg(test)]
mod recall_gate;
// Nothing collects or shows relationships yet; the tables land first.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) mod relations;
pub mod retrieve;
pub mod segment;
pub mod source;
pub mod spoiler;
pub mod summarize;
pub mod vector;
pub mod vocabulary;

pub const INDEX_VERSION: i64 = 1;
pub const RETRIEVAL_TOP_K: usize = 12;
/// Per-channel (lexical FTS and semantic vector) candidate pool size fetched
/// before RRF fusion in question retrieval. Aligned with the 90-question
/// recall gate (`E5(rrf10)`).
pub const HYBRID_CANDIDATE_POOL: usize = 50;
/// Maximum number of top-ranked hits kept after fusion for a question (chat
/// and X-Ray), cutting low-rank tail noise while preserving 95.6% R@20.
pub const CHAT_RETRIEVAL_MAX_HITS: usize = 20;
/// Under the P1 policy, the top 5 ranked hits expand to include their
/// immediate `±1` same-section neighbors while hits 6–20 are sent as single
/// chunks (consecutive hits in the same section still merge).
pub const CHAT_NEIGHBOR_EXPAND_TOP_N: usize = 5;
/// Token ceiling for retrieved question excerpts sent to the model (P1:
/// tightened from 24k to 14k alongside the top-20 cap and top-5 neighbor
/// expansion). Shared by chat and X-Ray (`XRAY_RETRIEVAL_BUDGET_TOKENS`).
pub const RETRIEVAL_BUDGET_TOKENS: usize = 14_000;
pub const OVERVIEW_BUDGET_TOKENS: usize = 1_500;
pub const CHUNK_TARGET_TOKENS: usize = 350;
pub const CHUNK_MAX_TOKENS: usize = 500;
pub const SNIPPET_MAX_CHARS: usize = 120;

/// How a long grounding pass reports how far it has got: `(done, total)`,
/// counted in whatever unit that pass works in, called once per unit of
/// progress.
///
/// A callback rather than an `AppHandle` — even though several files here
/// already take one — because the alternative is worse in a specific way.
/// The channel these numbers end up on and the payload they arrive in belong
/// to `commands::ai::book_index`, which owns the four-phase run they are one
/// phase of; handing the pass an `AppHandle` would mean either importing that
/// command module's payload type down here, or inventing a second progress
/// event with its own shape for the same run. Neither is worth it for a
/// two-integer report. It also keeps these passes callable from a test with
/// no mock app.
///
/// `Sync`, not `Send`: the callback is borrowed across an `await` inside an
/// async fn whose future has to be `Send`, and `&T` is `Send` exactly when
/// `T` is `Sync`.
pub type ProgressFn<'a> = &'a (dyn Fn(usize, usize) + Sync);

pub use extract::{BlockText, SectionText};
pub use index::IndexStatus;
#[cfg(test)]
pub use retrieve::retrieve;
pub use retrieve::{CitedSource, RetrievedChunk};

/// Shared by the live runs in `context.rs` and `aliases.rs`: both need the
/// reader's own database, and neither may open it.
#[cfg(test)]
pub mod live_data {
    /// The reader's app data, copied — never opened. `-wal` and `-shm` come
    /// along because the running app checkpoints lazily, and a copy of the main
    /// file alone would silently miss its most recent writes.
    ///
    /// `None` means there is no Lantern installation here to copy, which is the
    /// normal state on CI and the reason every caller is `#[ignore]`d.
    pub fn copy_app_data(destination: &std::path::Path) -> Option<()> {
        let source = home()?.join("Library/Application Support/com.klaragraff.lantern");
        if !source.join("secrets.db").exists() {
            return None;
        }
        for name in [
            "lantern.db",
            "lantern.db-wal",
            "lantern.db-shm",
            "secrets.db",
        ] {
            let from = source.join(name);
            if from.exists() {
                std::fs::copy(&from, destination.join(name)).ok()?;
            }
        }
        Some(())
    }

    fn home() -> Option<std::path::PathBuf> {
        std::env::var_os("HOME").map(std::path::PathBuf::from)
    }
}
