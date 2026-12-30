//! Per-device event-log sync engine (issue #185).
//!
//! Every mutating Tauri command records its change through
//! [`writer::SyncWriter`], which queues events in `_pending_publish`. When
//! sync is enabled, `boot_sync_engine` in `lib.rs` hands the writer its
//! [`log::EventLog`] and starts the flush worker, then installs the
//! [`replay`] engine and the [`watcher`] that pulls other devices' events
//! back in. While sync is off the queue simply fills and nothing is
//! published. [`migration`] stores the on/off setting, and [`snapshot`]
//! compacts a device's log and bootstraps a new device from a peer's. `docs/arch/overview.md` gives the wider picture.

// Flip only when all repair readers, writers and recovery paths ship together.
// A Cargo feature would also turn this on in --all-features builds, so test
// builds opt in with `RUSTFLAGS="--cfg lantern_sync_repair_test"` instead
// (the `Sync repair on` CI job). build.rs refuses that cfg in release builds.
pub(crate) const SYNC_REPAIR_ENABLED: bool = cfg!(lantern_sync_repair_test);

pub(crate) mod book_fields;
pub mod activity;
pub(crate) mod ai_notes;
pub mod compat;
#[cfg(test)]
mod compat_tests;
#[cfg(test)]
mod compat_fixture;
pub(crate) mod covers;
pub mod device;
pub mod events;
pub mod log;
pub mod merge;
pub mod migration;
pub mod peers;
pub mod remote;
pub mod replay;
pub mod snapshot;
pub mod transfer;
pub mod validation;
pub mod watcher;
pub mod writer;

/// Run only by the `Sync repair on` CI job, which builds with
/// `--cfg lantern_sync_repair_test`; it checks the cfg reached the switch.
#[cfg(all(test, lantern_sync_repair_test))]
#[test]
fn sync_repair_test_cfg_turns_switch_on() {
    assert!(SYNC_REPAIR_ENABLED);
}
