//! What identifies one version of a file beyond its size and mtime.

/// Device, inode and change time (seconds, nanoseconds) on Unix: any rename
/// over the path or any write changes one of them. `None` elsewhere.
pub fn extra_stamp(meta: &std::fs::Metadata) -> Option<(u64, u64, i64, i64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some((meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()))
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}
