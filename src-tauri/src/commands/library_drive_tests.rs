use super::*;
use crate::commands::books::do_import_from_path;
use crate::sync::remote::testing::{DavServer, PASSWORD, USER};
use crate::sync::writer::SyncWriter;
use std::sync::Arc;
use tempfile::TempDir;

fn account(url: &str) -> DriveAccount {
    DriveAccount { server_url: url.into(), username: USER.into(), plain_http_accepted: true }
}

fn said(result: AppResult<impl Sized>) -> String {
    result.err().expect("an error").to_string()
}

fn drive(server: &DavServer) -> LibraryDrive {
    open_drive(&account(&server.url()), PASSWORD).unwrap()
}

/// `download` with nobody watching or cancelling.
async fn fetch(drive: &LibraryDrive, path: &str, dir: &Path) -> AppResult<Downloaded> {
    let (_cancel, cancelled) = watch::channel(false);
    download(drive, path, dir, cancelled, |_, _| {}).await
}

fn downloads_left(dir: &Path) -> usize {
    fs::read_dir(dir.join(TEMP_DIR)).map_or(0, |entries| entries.count())
}

fn typed(url: &str, password: &str) -> Stored {
    Stored { account: account(url), password: password.into() }
}

fn saved(secrets: &Secrets) -> Option<(String, String)> {
    stored(secrets).unwrap().map(|s| (s.account.server_url, s.password))
}

#[tokio::test]
async fn connecting_looks_first_and_keeps_the_old_account_if_it_fails() {
    let (server, state) = (DavServer::start().await, LibraryDriveState::default());
    let secrets = Secrets::init_in_memory().unwrap();
    assert_eq!(said(connected(&secrets)), "LIBRARY_DRIVE_NOT_CONNECTED");
    connect(typed(&server.url(), PASSWORD), &secrets, &state).await.unwrap();
    let first = Some((server.url(), PASSWORD.to_string()));
    assert_eq!(saved(&secrets), first);
    // Files are noted for the drive they came from, and forgotten with it.
    let seen = || Seen { fingerprint: "e:1".into(), sha256: "x".into() };
    remember(&state, &secrets, &account("https://other.example"), "a.epub", seen()).unwrap();
    assert!(all_seen(&secrets).unwrap().is_empty());
    remember(&state, &secrets, &account(&server.url()), "a.epub", seen()).unwrap();
    connect(typed(&server.url(), PASSWORD), &secrets, &state).await.unwrap();
    assert!(all_seen(&secrets).unwrap().is_empty());
    remember(&state, &secrets, &account(&server.url()), "a.epub", seen()).unwrap();
    assert!(server.requests().iter().all(|r| r.method == "PROPFIND"));

    let wrong = connect(typed(&server.url(), "wrong"), &secrets, &state).await;
    assert_eq!(said(wrong), "LIBRARY_DRIVE_AUTH");
    server.set_offline(true);
    let offline = connect(typed(&server.url(), "new"), &secrets, &state).await;
    assert_eq!(said(offline), "LIBRARY_DRIVE_OFFLINE");
    assert_eq!(saved(&secrets), first);

    // Not gone as long as the password may still be there.
    secrets.fail_next_delete_for_test();
    assert!(disconnect(&secrets, &state).is_err());
    assert_eq!(saved(&secrets), first);
    disconnect(&secrets, &state).unwrap();
    assert!(!secrets.has_stored_secret_metadata(ACCOUNT_KEY));
    assert!(!secrets.has_stored_secret_metadata(SEEN_KEY));
}

#[tokio::test]
async fn a_late_connection_does_not_undo_a_later_choice() {
    let (server, state) = (DavServer::start().await, LibraryDriveState::default());
    let secrets = Secrets::init_in_memory().unwrap();
    // On one thread the attempt runs up to its first wait, then the rest.
    let late = connect(typed(&server.url(), PASSWORD), &secrets, &state);
    let (late, gone) = tokio::join!(late, async { disconnect(&secrets, &state) });
    gone.unwrap();
    assert_eq!(said(late), "LIBRARY_DRIVE_SUPERSEDED");
    assert_eq!(saved(&secrets), None);

    let slow = state.begin_change();
    connect(typed(&server.url(), PASSWORD), &secrets, &state).await.unwrap();
    assert!(state.finish_change(slow, || panic!("saved a stale account")).is_err());
}

#[test]
fn the_account_is_in_the_secrets_file_only_and_a_reset_takes_it() {
    let root = tempfile::TempDir::new().unwrap();
    let dir = root.path().join("com.klaragraff.lantern-test");
    std::fs::create_dir_all(&dir).unwrap();
    let secrets = Secrets::init(&dir).unwrap();
    let value = serde_json::to_string(&typed("https://nas.example", "hidden")).unwrap();
    secrets.set(ACCOUNT_KEY, &value).unwrap();
    for entry in std::fs::read_dir(&dir).unwrap() {
        let name = entry.unwrap().file_name().into_string().unwrap();
        assert!(name.starts_with("secrets.db"), "{name}");
    }
    drop(secrets);
    crate::reset::request(&dir).unwrap();
    assert!(crate::reset::apply_pending(&dir).unwrap());
    assert_eq!(saved(&Secrets::init(&dir).unwrap()), None);
}

#[tokio::test]
async fn errors_are_codes_without_details() {
    let mut typed = account("http://nas.example/dav");
    typed.plain_http_accepted = false;
    assert_eq!(said(open_drive(&typed, "x")), "LIBRARY_DRIVE_PLAIN_HTTP");
    assert_eq!(said(open_drive(&account("nas"), "x")), "LIBRARY_DRIVE_CONFIG");
    assert_eq!(error_code(RemoteError::Auth).to_string(), "LIBRARY_DRIVE_AUTH");
    assert_eq!(error_code(RemoteError::Forbidden).to_string(), "LIBRARY_DRIVE_FORBIDDEN");
    let full = RemoteError::Local(ErrorKind::StorageFull.into());
    assert_eq!(error_code(full).to_string(), "LIBRARY_DRIVE_DISK_FULL");
    let secret = RemoteError::Offline("https://cdn.example/x?sign=abc".into());
    assert_eq!(error_code(secret).to_string(), "LIBRARY_DRIVE_OFFLINE");
}

#[tokio::test]
async fn lists_folders_and_the_books_lantern_can_open() {
    let server = DavServer::start().await;
    for path in ["书/a.txt", "书/film.mkv", "书/深/b.EPUB"] {
        server.put_file(path, b"x");
    }
    let drive = drive(&server);
    let dir = TempDir::new().unwrap();
    let db = Db::init_split(dir.path(), dir.path()).unwrap().0;
    let secrets = Secrets::init_in_memory().unwrap();
    for (folder, expected) in [
        ("", vec![("书", "书", true)]),
        ("书", vec![("a.txt", "书/a.txt", false), ("深", "书/深", true)]),
        ("书/深", vec![("b.EPUB", "书/深/b.EPUB", false)]),
    ] {
        let items = list_folder(&drive, folder, &secrets, &db).await.unwrap();
        let items = items.iter().map(|i| (i.name.as_str(), i.path.as_str(), i.is_dir));
        assert_eq!(items.collect::<Vec<_>>(), expected);
    }
    assert_eq!(said(list_folder(&drive, "gone", &secrets, &db).await), "LIBRARY_DRIVE_NOT_FOUND");
    assert_eq!(said(list_folder(&drive, "../x", &secrets, &db).await), "LIBRARY_DRIVE_PROTOCOL");
    let wrong = open_drive(&account(&server.url()), "wrong").unwrap();
    assert_eq!(said(list_folder(&wrong, "", &secrets, &db).await), "LIBRARY_DRIVE_AUTH");
}

#[tokio::test]
async fn a_listing_knows_what_is_on_the_shelf() {
    let server = DavServer::start().await;
    server.put_file("书/a.txt", b"Chapter 1\n\nIt was the best of times.");
    server.put_file("书/film.mkv", b"x");
    server.put_file("书/深/b.epub", b"x");
    let (dir, drive) = (TempDir::new().unwrap(), drive(&server));
    let db = Db::init_split(dir.path(), dir.path()).unwrap().0;
    let secrets = Secrets::init_in_memory().unwrap();
    let shelf = || async {
        let items = list_folder(&drive, "书", &secrets, &db).await.unwrap();
        items.into_iter().map(|i| (i.path, i.is_dir, i.book_id)).collect::<Vec<_>>()
    };
    let nothing = [("书/a.txt".to_string(), false, None), ("书/深".into(), true, None)];
    assert_eq!(shelf().await, nothing);

    let book = fetch(&drive, "书/a.txt", dir.path()).await.unwrap();
    let sync = SyncWriter::new("dev-A".to_string());
    do_import_from_path(book.file.to_str().unwrap(), &db, &sync).unwrap();
    let sha256 = book.sha256.clone();
    let id = book_with_content(&db, &sha256).unwrap();
    assert!(id.is_some());
    let seen = Seen { fingerprint: book.fingerprint.clone(), sha256 };
    let value = serde_json::to_string(&typed(&server.url(), PASSWORD)).unwrap();
    secrets.set(ACCOUNT_KEY, &value).unwrap();
    let state = LibraryDriveState::default();
    remember(&state, &secrets, &account(&server.url()), "书/a.txt", seen).unwrap();
    assert_eq!(shelf().await[0].2, id);

    // Gone from the shelf: offered again.
    db.conn.lock().unwrap().execute("UPDATE books SET source_sha256 = 'other'", []).unwrap();
    assert_eq!(shelf().await, nothing);
    // Changed on the drive: another file.
    db.conn.lock().unwrap().execute("UPDATE books SET source_sha256 = ?1", [&book.sha256]).unwrap();
    assert_eq!(shelf().await[0].2, id);
    server.put_file("书/a.txt", b"A second edition.");
    assert_eq!(shelf().await, nothing);
}

#[tokio::test]
async fn a_download_reports_goes_on_after_a_cut_and_cleans_up() {
    let server = DavServer::start().await;
    let text: Vec<u8> = (0..300_000u32).map(|i| b'a' + (i % 26) as u8).collect();
    server.put_file("a.txt", &text);
    server.cut_next_get_after(50_000);
    let (dir, drive) = (TempDir::new().unwrap(), drive(&server));
    let (_cancel, cancelled) = watch::channel(false);
    let last = Arc::new(Mutex::new((0, 0)));
    let seen = last.clone();
    let book = download(&drive, "a.txt", dir.path(), cancelled, move |received, total| {
        *seen.lock().unwrap() = (received, total);
    })
    .await
    .unwrap();
    assert_eq!(fs::read(&book.file).unwrap(), text);
    assert_eq!(*last.lock().unwrap(), (300_000, 300_000));
    assert_eq!(server.requests().iter().filter(|r| r.method == "GET").count(), 2);
    assert_eq!(downloads_left(dir.path()), 1);
    drop(book);
    assert_eq!(downloads_left(dir.path()), 0);

    // Cut every time: given up after three.
    server.clear_requests();
    server.cut_next_get_after(1_000);
    let (_cancel, cancelled) = watch::channel(false);
    let cut_again = |_, _| server.cut_next_get_after(1_000);
    let result = download(&drive, "a.txt", dir.path(), cancelled, cut_again).await;
    assert_eq!(said(result), "LIBRARY_DRIVE_INTERRUPTED");
    assert_eq!(server.requests().iter().filter(|r| r.method == "GET").count(), 3);
    assert_eq!(downloads_left(dir.path()), 0);
}

#[tokio::test]
async fn cancelling_or_leaving_stops_the_download_up_to_its_end() {
    let server = DavServer::start().await;
    server.put_file("a.txt", &vec![b'a'; 30_000_000]);
    let (dir, drive) = (TempDir::new().unwrap(), drive(&server));
    let (secrets, state) = (Secrets::init_in_memory().unwrap(), LibraryDriveState::default());
    for (leave, at_the_end) in [(false, false), (true, false), (false, true)] {
        let (running, cancelled) = state.begin_download().unwrap();
        assert_eq!(said(state.begin_download()), "LIBRARY_DRIVE_BUSY");
        let stop = |received, total| match (received == total || !at_the_end, leave) {
            (true, true) => disconnect(&secrets, &state).unwrap(),
            (true, false) => state.lock().cancel(),
            _ => {}
        };
        let result = download(&drive, "a.txt", dir.path(), cancelled, stop).await;
        assert_eq!(said(result), "LIBRARY_DRIVE_CANCELLED");
        drop(running);
        // A finished download is deleted by the thread that was checking it.
        while downloads_left(dir.path()) > 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

#[tokio::test]
async fn what_is_not_the_book_is_refused_and_deleted() {
    let server = DavServer::start().await;
    let page = b"\n<!DOCTYPE html><html><body>Sign in</body></html>";
    server.put_file("page.txt", page);
    server.put_file("page.epub", page);
    server.put_file("short.html", page);
    server.understate("short.html", 7);
    server.put_file("real.html", page);
    let (dir, drive) = (TempDir::new().unwrap(), drive(&server));
    for (path, expected) in [
        ("page.txt", "NOT_A_BOOK"),
        ("page.epub", "NOT_A_BOOK"),
        ("film.mkv", "NOT_A_BOOK"),
        ("short.html", "PROTOCOL"),
        ("gone.epub", "NOT_FOUND"),
        ("../a.epub", "PROTOCOL"),
    ] {
        let result = fetch(&drive, path, dir.path()).await;
        assert_eq!(said(result), format!("LIBRARY_DRIVE_{expected}"), "{path}");
    }
    assert!(fetch(&drive, "real.html", dir.path()).await.is_ok());
    server.set_offline(true);
    assert_eq!(said(fetch(&drive, "real.html", dir.path()).await), "LIBRARY_DRIVE_OFFLINE");
    assert_eq!(downloads_left(dir.path()), 0);
}

#[test]
fn a_launch_clears_what_a_kill_left_behind() {
    let dir = TempDir::new().unwrap();
    clean_up(dir.path());
    let left = dir.path().join(TEMP_DIR).join("1");
    fs::create_dir_all(&left).unwrap();
    fs::write(left.join("half.epub"), b"PK").unwrap();
    clean_up(dir.path());
    assert!(!dir.path().join(TEMP_DIR).exists());
}

#[test]
fn a_remote_name_becomes_a_plain_file_name() {
    for (name, local) in [
        ("傲慢与偏见 (Austen).epub", "傲慢与偏见 (Austen).epub"),
        (r"..\..\evil.epub", "_.._evil.epub"),
        ("C:\\a\n?.txt", "C__a__.txt"),
        ("con.txt", "_con.txt"),
        ("COM1.v2.epub", "_COM1.v2.epub"),
        (".epub", "_.epub"),
        ("... .pdf", "_.pdf"),
    ] {
        assert_eq!(local_name(name), local);
    }
    let long = local_name(&format!("{}.epub", "书".repeat(300)));
    assert!(long.len() < 160 && long.ends_with("书.epub"));
}
