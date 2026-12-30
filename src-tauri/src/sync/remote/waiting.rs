//! What this device has not sent to the drive yet, asked before 重置全部数据
//! deletes the only copy. Compares the sync folder with the transfer record
//! by size and time; no network, and nothing is changed.
//!
//! Only for a device on the drive alone: the iCloud folder survives a reset.

use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::Path;

use super::paths::{FileKind, Owner};
use super::state::{LocalStamp, StateFile};
use super::transfer::{AlsoOwned, TransferConfig};

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Waiting {
    /// Book and source files, by path in the sync folder.
    pub book_files: BTreeSet<String>,
    /// Anything else: this device's log or snapshot, a cover, a font, word
    /// notes.
    pub changes: bool,
    /// The last look at the drive was not finished: there may be more, and
    /// nothing listed here does not mean that nothing is waiting.
    pub in_doubt: bool,
}

/// `left_behind`: the local library folder, whose files move into the sync
/// folder when sync goes on; one that did not move is never sent.
///
/// An error means it cannot be told, never that nothing is waiting.
pub fn waiting(config: &TransferConfig, left_behind: &Path) -> io::Result<Waiting> {
    if config.also_owned.as_ref().is_some_and(AlsoOwned::uncertain) {
        return Err(io::Error::other("import record unreadable"));
    }
    let state = StateFile::read(&config.state_path, &config.account)?;
    // A folder that is gone would otherwise read as "nothing here".
    fs::read_dir(&config.data_dir)?;
    let mut out = Waiting { in_doubt: state.in_doubt, ..Waiting::default() };
    // What was left behind first: a file moved meanwhile is then seen in one
    // place or the other.
    let left = config.sync_dirs().map(|dir| (left_behind, dir));
    let sent_from = config.sync_dirs().map(|dir| (config.data_dir.as_path(), dir));
    for (root, dir) in left.chain(sent_from) {
        let entries = match fs::read_dir(root.join(dir)) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        for entry in entries {
            let entry = entry?;
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let Some(class) = config.classify(dir, &name) else {
                continue;
            };
            // Another device's file is that device's to send. The manifest
            // only says when this device was last here.
            if matches!(class.owner, Owner::Peer(_)) || class.kind == FileKind::Manifest {
                continue;
            }
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                // Replaced or removed since the listing.
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            if !meta.is_file() || (class.kind == FileKind::Log && meta.len() == 0) {
                continue;
            }
            let rel = format!("{dir}/{name}");
            let sent = if root == left_behind {
                config.data_dir.join(&rel).exists()
            } else {
                state.synced.get(&rel).map(|s| s.local) == Some(LocalStamp::from_meta(&meta))
                    && !state.missing_on_drive.contains(&rel)
            };
            if sent {
                continue;
            }
            if class.kind.is_book_blob() {
                out.book_files.insert(rel);
            } else {
                out.changes = true;
            }
        }
    }
    Ok(out)
}
