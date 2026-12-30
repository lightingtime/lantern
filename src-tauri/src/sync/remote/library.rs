//! Reading books from a WebDAV drive the user keeps them on. Not sync: it has
//! an account of its own, sees the whole address the user typed rather than a
//! `Lantern/` folder, and can only look and download. [`LibraryDrive`] keeps
//! the store private and offers nothing that writes, moves or deletes, so no
//! caller can change the user's files.

use std::time::Duration;

use super::store::{ChunkSink, GetOutcome, RemoteEntry, RemoteError, RemoteResult, RemoteStore};
use super::webdav::{WebDavConfig, WebDavStore};

/// Give up on a drive that sends nothing for this long. A drive behind a
/// gateway may fetch the file itself before the first byte.
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LibraryEntry {
    pub is_dir: bool,
    pub file: RemoteEntry,
}

#[derive(Debug)]
pub struct LibraryDrive {
    store: WebDavStore,
}

impl LibraryDrive {
    /// `plain_http_accepted`: the user was told that an `http://` address
    /// carries the password and the books unencrypted.
    pub fn new(
        address: &str,
        username: &str,
        password: &str,
        plain_http_accepted: bool,
    ) -> RemoteResult<Self> {
        let mut config = WebDavConfig::new(address, username, password);
        config.allow_plain_http = plain_http_accepted;
        Self::with_config(config)
    }

    pub(super) fn with_config(mut config: WebDavConfig) -> RemoteResult<Self> {
        // A web page's address (`/#/books`, `/dav?x=1`): every path added to it
        // would end up behind the mark and reach the same page.
        if config.server_url.contains(['?', '#']) {
            return Err(RemoteError::Config("server address must not contain ? or #".into()));
        }
        config.root_dir = String::new();
        config.follow_redirects = true;
        config.idle_timeout.get_or_insert(IDLE_TIMEOUT);
        Ok(LibraryDrive { store: WebDavStore::new(config)? })
    }

    /// The folders and files directly inside `folder` (`""` is the address
    /// itself), in the server's order, hidden ones left out.
    pub async fn list(&self, folder: &str) -> RemoteResult<Vec<LibraryEntry>> {
        check_path(folder, true)?;
        let listed = self.store.propfind(folder, true, "1").await?.ok_or(RemoteError::NotFound)?;
        // The reply holds the folder itself too. It is found by its place above
        // the others, not by the address asked for: behind a proxy the server
        // may know itself by another path.
        let own = listed
            .iter()
            .enumerate()
            .filter(|(_, item)| item.is_dir)
            .min_by_key(|(_, item)| item.path.len())
            .filter(|(at, own)| {
                let inside = format!("{}/", own.path);
                listed
                    .iter()
                    .enumerate()
                    .all(|(i, item)| i == *at || item.path.starts_with(&inside))
            })
            .map(|(at, _)| at)
            .ok_or_else(|| RemoteError::Protocol("the reply is not a folder".into()))?;
        Ok(listed
            .into_iter()
            .enumerate()
            .filter(|(i, _)| *i != own)
            .filter_map(|(_, item)| Some(LibraryEntry { is_dir: item.is_dir, file: item.entry? }))
            .filter(|entry| !entry.file.name.starts_with('.'))
            .collect())
    }

    /// One file as the drive has it now, or `None` when it is gone.
    pub async fn stat(&self, path: &str) -> RemoteResult<Option<RemoteEntry>> {
        check_path(path, false)?;
        self.store.stat(path).await
    }

    /// Read a file into `sink`, on from `offset` when the file still has
    /// `fingerprint`. Dropping the future stops the download.
    pub async fn download(
        &self,
        path: &str,
        offset: u64,
        fingerprint: Option<&str>,
        max_bytes: u64,
        sink: &mut dyn ChunkSink,
    ) -> RemoteResult<GetOutcome> {
        check_path(path, false)?;
        self.store.get(path, offset, fingerprint, max_bytes, sink).await
    }
}

/// `.` and `..` would leave the address the user connected.
fn check_path(path: &str, root_allowed: bool) -> RemoteResult<()> {
    if (path.is_empty() && root_allowed)
        || path.split('/').all(|segment| !matches!(segment, "" | "." | ".."))
    {
        Ok(())
    } else {
        Err(RemoteError::Protocol("not a path inside the drive".into()))
    }
}
