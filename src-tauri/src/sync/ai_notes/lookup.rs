//! Before the AI is asked: have the reader's other devices done it already?
//! Files that land are read in by themselves (`publisher`); this is for the
//! chapter being opened now, or the whole book about to be prepared, whose
//! notes may still be on their way.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, Runtime};
use uuid::Uuid;

use super::files;
use crate::commands::remote_sync::RemoteSyncState;
use crate::commands::sync::SyncState;
use crate::db::Db;
use crate::sync::remote::runner::RemoteSyncClient;
use crate::sync::replay::ReplayEngine;

/// The longest the AI waits for it.
const PATIENCE: Duration = Duration::from_secs(8);
const POLL: Duration = Duration::from_millis(250);
/// A book is asked about once in this time: chapters are opened in a row.
const AGAIN_AFTER: Duration = Duration::from_secs(10 * 60);

/// The last look for a book. Held while looking, so that word notes and
/// sentence translations, asked for together, share one answer; another
/// book's asker does not wait.
#[derive(Default)]
struct Look {
    ended: Option<Instant>,
    /// Everything was asked, so not again for a while.
    whole: bool,
}
static LOOKS: Mutex<Option<HashMap<String, Arc<tokio::sync::Mutex<Look>>>>> = Mutex::new(None);

/// Brings in what other devices made for this book, as far as it comes within
/// `PATIENCE`. Never an error: without it the AI is asked, as before. Called
/// where the AI is about to be asked, never where a page waits to be drawn.
pub async fn look_first<R: Runtime>(app: &AppHandle<R>, db: &Db, book: &str) {
    if !super::ENABLED {
        return;
    }
    let engine = app.try_state::<SyncState>().and_then(|state| state.engine_snapshot().ok().flatten());
    let Some(engine) = engine else {
        return;
    };
    let drive = app.try_state::<RemoteSyncState>().and_then(|state| state.client());
    look(engine, drive, db, book, has_network).await;
}

pub(crate) async fn look(engine: Arc<ReplayEngine>, drive: Option<RemoteSyncClient>, db: &Db, book: &str, online: fn() -> bool) {
    // Offline there is nothing to wait for, and the next chapter asks again.
    if !online() {
        return;
    }
    let start = Instant::now();
    let until = start + PATIENCE;
    let last = {
        let mut books = LOOKS.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(books.get_or_insert_default().entry(book.to_string()).or_default())
    };
    // Out of time in the queue: no more waiting, but what has landed is read.
    let mut last = tokio::time::timeout_at(until.into(), last.lock()).await.ok();
    // Somebody else looked while this one waited, or not long ago.
    if last.as_ref().and_then(|last| last.ended.map(|at| (at, last.whole))).is_some_and(|(at, whole)| at >= start || (whole && at.elapsed() < AGAIN_AFTER)) {
        return;
    }
    let mut whole = true;
    if let Some(drive) = drive.filter(|_| last.is_some()) {
        // Past the time the pass goes on by itself; its files are read later.
        let pass = tokio::time::timeout_at(until.into(), drive.sync_if_healthy_wait()).await;
        // Without the drive, what iCloud brought is still worth a look.
        whole = !matches!(pass, Ok(Err(_)));
    }
    let (db, name) = (db.clone(), book.to_string());
    let read = move || {
        let own = Uuid::parse_str(&engine.self_device).ok()?;
        while files::awaiting_icloud(&engine.shared_dir, &db, own, &name) && Instant::now() < until {
            std::thread::sleep(POLL);
        }
        files::read_in(&engine.shared_dir, &db, own, Some(&name), &|| false).err()
    };
    if let Ok(Some(error)) = tauri::async_runtime::spawn_blocking(read).await {
        log::warn!("sync: could not look for notes of other devices: {error}");
    }
    if let Some(last) = &mut last {
        **last = Look { ended: Some(Instant::now()), whole };
    }
}

/// Whether this device has a way out at all. Asks the system for a route to a
/// documentation address and sends nothing.
fn has_network() -> bool {
    let route = |from: &str, to: &str| std::net::UdpSocket::bind(from).is_ok_and(|socket| socket.connect(to).is_ok());
    route("0.0.0.0:0", "192.0.2.1:9") || route("[::]:0", "[2001:db8::1]:9")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::log::EventLog;
    use tempfile::TempDir;

    const OWN: &str = "aaaaaaaa-0000-4000-8000-00000000000a";

    fn device(book: &str) -> (TempDir, Db, Arc<ReplayEngine>) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let sql = "INSERT INTO books (id, title, author, file_path, source_format, status, progress, created_at, updated_at)
                   VALUES (?1, 'T', 'A', 'x', 'epub', 'reading', 0, 1, 1)";
        db.conn.lock().unwrap().execute(sql, [book]).unwrap();
        let shared = dir.path().join("shared");
        std::fs::create_dir_all(shared.join("ai-notes")).unwrap();
        std::fs::create_dir_all(shared.join("logs")).unwrap();
        let log = Arc::new(EventLog::open(&shared.join(format!("logs/{OWN}.jsonl")), OWN, false).unwrap());
        (dir, db, Arc::new(ReplayEngine::new(shared, OWN.to_string(), log)))
    }

    fn peer_file(book: &str) -> (String, Vec<u8>) {
        let row = format!(r#"{{"section":0,"hash":"{}","start":null,"at":1,"items":[]}}"#, "ab".repeat(32));
        let json = format!(r#"{{"v":1,"rev":1,"words":{{"prompt":1,"rows":[{row}]}}}}"#);
        let rel = format!("ai-notes/{book}.bbbbbbbb-0000-4000-8000-00000000000b.json.gz");
        (rel, super::super::pack(json.as_bytes()).unwrap())
    }

    fn rows(db: &Db) -> i64 {
        db.reader().query_row("SELECT COUNT(*) FROM pregloss_cache", [], |row| row.get(0)).unwrap()
    }

    #[tokio::test]
    async fn offline_it_does_not_wait_and_online_it_waits_for_icloud() {
        let (_dir, db, engine) = device("cloud");
        let (rel, bytes) = peer_file("cloud");
        let path = engine.shared_dir.join(rel);
        let placeholder = crate::icloud::icloud_placeholder_path(&path).unwrap();
        std::fs::write(&placeholder, "stub").unwrap();
        let start = Instant::now();
        look(engine.clone(), None, &db, "cloud", || false).await;
        assert!(start.elapsed() < Duration::from_millis(200) && rows(&db) == 0);

        let landing = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(600)).await;
            std::fs::write(&path, bytes).unwrap();
            std::fs::remove_file(placeholder).unwrap();
        });
        // Both kinds of notes ask at once, and both find the answer.
        let ask = || async {
            look(engine.clone(), None, &db, "cloud", || true).await;
            rows(&db)
        };
        assert_eq!(tokio::join!(ask(), ask()), (1, 1));
        landing.await.unwrap();
        assert!(start.elapsed() < PATIENCE);
    }

    #[tokio::test]
    async fn those_who_wait_share_the_time_and_what_has_landed() {
        let (_dir, db, engine) = device("shared");
        let path = engine.shared_dir.join(peer_file("shared").0);
        std::fs::write(crate::icloud::icloud_placeholder_path(&path).unwrap(), "stub").unwrap();
        let start = Instant::now();
        // Another device's file is here already, and each of them gets it.
        let landed = peer_file("shared").0.replace("bbbbbbbb", "cccccccc");
        std::fs::write(engine.shared_dir.join(landed), peer_file("shared").1).unwrap();
        let ask = || async {
            look(engine.clone(), None, &db, "shared", || true).await;
            rows(&db)
        };
        assert_eq!(tokio::join!(ask(), ask(), ask()), (1, 1, 1));
        assert!(start.elapsed() < PATIENCE + Duration::from_secs(2), "{:?}", start.elapsed());
    }

    #[tokio::test]
    async fn a_file_that_does_not_come_is_waited_for_once() {
        let (_dir, db, engine) = device("late");
        let path = engine.shared_dir.join(peer_file("late").0);
        std::fs::write(crate::icloud::icloud_placeholder_path(&path).unwrap(), "stub").unwrap();
        let start = Instant::now();
        look(engine.clone(), None, &db, "late", || true).await;
        let first = start.elapsed();
        assert!(first >= PATIENCE && first < PATIENCE + Duration::from_secs(2), "{first:?}");
        look(engine, None, &db, "late", || true).await;
        assert!(start.elapsed() - first < Duration::from_millis(200));
    }
}
