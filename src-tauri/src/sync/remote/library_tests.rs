//! [`LibraryDrive`] against the in-process WebDAV server, and against small
//! scripted servers for what that one does not do: redirects and odd listings.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::library::LibraryDrive;
use super::store::{ChunkSink, RemoteError, RemoteResult};
use super::testing::{DavServer, PASSWORD, USER};
use super::webdav::{RetryPolicy, WebDavConfig};

const CAP: u64 = 1 << 20;

fn drive(url: &str, password: &str) -> LibraryDrive {
    let mut config = WebDavConfig::new(url, USER, password);
    config.allow_plain_http = true;
    config.idle_timeout = Some(Duration::from_secs(1));
    // Must not matter: a book may take longer than any limit on the whole.
    config.request_timeout = Duration::from_millis(200);
    config.retry = RetryPolicy {
        attempts: 2,
        base_delay: Duration::from_millis(5),
        max_delay: Duration::from_millis(20),
    };
    LibraryDrive::with_config(config).unwrap()
}

#[derive(Default)]
struct Sink(Vec<u8>);

impl ChunkSink for Sink {
    fn write(&mut self, chunk: &[u8]) -> std::io::Result<()> {
        self.0.extend_from_slice(chunk);
        Ok(())
    }
    fn restart(&mut self) -> std::io::Result<()> {
        self.0.clear();
        Ok(())
    }
}

async fn fetch(drive: &LibraryDrive, path: &str) -> RemoteResult<Vec<u8>> {
    let mut sink = Sink::default();
    drive.download(path, 0, None, CAP, &mut sink).await.map(|_| sink.0)
}

/// A server that answers each request with `answer(target)` (a whole HTTP
/// reply) and keeps the request heads. It rests after each `|` it sends;
/// `stall` leaves the connection open.
struct Scripted {
    url: String,
    heads: Arc<Mutex<Vec<String>>>,
}

async fn scripted(
    stall: bool,
    answer: impl Fn(&str) -> String + Send + Sync + 'static,
) -> Scripted {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let heads = Arc::new(Mutex::new(Vec::new()));
    let (seen, answer) = (heads.clone(), Arc::new(answer));
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let (seen, answer) = (seen.clone(), answer.clone());
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut chunk).await {
                        Ok(n) if n > 0 => buf.extend_from_slice(&chunk[..n]),
                        _ => return,
                    }
                }
                let head = String::from_utf8_lossy(&buf).to_ascii_lowercase();
                let target = head.split(' ').nth(1).unwrap_or("").to_string();
                seen.lock().unwrap().push(head);
                for part in answer(&target).split_inclusive('|') {
                    let _ = stream.write_all(part.as_bytes()).await;
                    if part.ends_with('|') {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
                if stall {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
                let _ = stream.shutdown().await;
            });
        }
    });
    Scripted { url, heads }
}

fn reply(status: &str, headers: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",
        body.len()
    )
}

fn sent_to(location: &str) -> String {
    reply("302 Found", &format!("Location: {location}\r\n"), "")
}

fn multistatus(entries: &[(&str, bool)]) -> String {
    let body: String = entries
        .iter()
        .map(|(href, dir)| {
            let kind = if *dir { "<d:collection/>" } else { "" };
            format!("<d:response><d:href>{href}</d:href><d:propstat><d:prop><d:resourcetype>{kind}</d:resourcetype><d:getcontentlength>7</d:getcontentlength></d:prop></d:propstat></d:response>")
        })
        .collect();
    reply(
        "207 Multi-Status",
        "",
        &format!("<d:multistatus xmlns:d=\"DAV:\">{body}</d:multistatus>"),
    )
}

#[tokio::test]
async fn lists_folders_and_files_without_the_folder_itself() {
    let server = DavServer::start().await;
    for path in ["书/书/a.epub", "书/100% #1 & 傲慢?.epub", "书/.DS_Store", "top.pdf"] {
        server.put_file(path, b"book");
    }
    let drive = drive(&server.url(), PASSWORD);
    let names = |entries: Vec<super::library::LibraryEntry>| {
        entries.into_iter().map(|e| (e.is_dir, e.file.name)).collect::<Vec<_>>()
    };
    assert_eq!(
        names(drive.list("").await.unwrap()),
        [(false, "top.pdf".to_string()), (true, "书".into())]
    );
    // A folder holding one of the same name keeps the inner one.
    assert_eq!(
        names(drive.list("书").await.unwrap()),
        [(false, "100% #1 & 傲慢?.epub".to_string()), (true, "书".into())]
    );
    assert_eq!(fetch(&drive, "书/100% #1 & 傲慢?.epub").await.unwrap(), b"book");
    assert!(matches!(drive.list("no such").await, Err(RemoteError::NotFound)));
    // Nothing but looking and reading ever reached the server.
    assert!(server.requests().iter().all(|r| matches!(r.method.as_str(), "PROPFIND" | "GET")));
}

#[tokio::test]
async fn a_server_that_knows_itself_by_another_path_and_an_empty_folder() {
    let server = scripted(false, |target| match target {
        "/public/dav/" => {
            multistatus(&[("/dav/", true), ("/dav/dav/", true), ("/dav/x.epub", false)])
        }
        "/public/dav/empty/" => multistatus(&[("http://inner.example/dav/empty", true)]),
        _ => multistatus(&[("/dav/x.epub", false)]),
    })
    .await;
    let drive = drive(&format!("{}/public/dav", server.url), PASSWORD);
    let listed = drive.list("").await.unwrap();
    assert_eq!(listed.iter().map(|e| e.file.name.as_str()).collect::<Vec<_>>(), ["dav", "x.epub"]);
    // No etag: size and date stand in for it.
    assert!(listed[1].file.fingerprint().starts_with("m:7:"));
    assert!(drive.list("empty").await.unwrap().is_empty());
    assert!(matches!(drive.list("x.epub").await, Err(RemoteError::Protocol(_))));
}

#[tokio::test]
async fn paths_stay_inside_the_address() {
    let server = DavServer::start().await;
    let drive = drive(&server.url(), PASSWORD);
    for path in ["..", "a/../../b", "./a", "a//b", "/a"] {
        assert!(matches!(drive.list(path).await, Err(RemoteError::Protocol(_))), "{path}");
        assert!(drive.stat(path).await.is_err(), "{path}");
        assert!(fetch(&drive, path).await.is_err(), "{path}");
    }
    assert!(fetch(&drive, "").await.is_err());
    assert!(server.requests().is_empty());
}

#[tokio::test]
async fn follows_a_download_elsewhere_without_the_password() {
    let elsewhere = scripted(false, |target| match target {
        "/first" => sent_to("/second?sign=1"),
        _ => reply("200 OK", "", "the book"),
    })
    .await;
    let there = format!("{}/first", elsewhere.url);
    let server = scripted(false, move |target| match target {
        "/dav/book.epub" => sent_to("/dav/moved.epub"),
        _ => sent_to(&there),
    })
    .await;
    let drive = drive(&format!("{}/dav", server.url), PASSWORD);
    assert_eq!(fetch(&drive, "book.epub").await.unwrap(), b"the book");
    let own = server.heads.lock().unwrap().clone();
    assert_eq!(own.len(), 2);
    assert!(own.iter().all(|head| head.contains("authorization: basic")));
    let other = elsewhere.heads.lock().unwrap().clone();
    assert_eq!(other.len(), 2);
    assert!(other.iter().all(|head| !head.contains("authorization")), "{other:?}");
}

#[tokio::test]
async fn a_redirected_download_starts_again_instead_of_joining_two_editions() {
    let elsewhere = scripted(false, |_| reply("200 OK", "", "new edition")).await;
    let there = format!("{}/book", elsewhere.url);
    let server = scripted(false, move |_| sent_to(&there)).await;
    let mut sink = Sink(b"old".to_vec());
    let drive = drive(&server.url, PASSWORD);
    let outcome = drive.download("a.epub", 3, Some("e:\"old\""), CAP, &mut sink).await.unwrap();
    assert!(!outcome.resumed);
    assert_eq!(sink.0, b"new edition");
    assert!(server.heads.lock().unwrap()[0].contains("if-range"));
    assert!(!elsewhere.heads.lock().unwrap()[0].contains("range"));
}

#[tokio::test]
async fn follows_five_redirects_and_no_more() {
    let server = scripted(false, |target| match target {
        "/0" => reply("200 OK", "", "the book"),
        _ => sent_to(&format!("/{}", target[1..].parse::<u32>().unwrap() - 1)),
    })
    .await;
    let drive = drive(&server.url, PASSWORD);
    assert_eq!(fetch(&drive, "5").await.unwrap(), b"the book");
    assert!(matches!(fetch(&drive, "6").await, Err(RemoteError::Protocol(_))));
}

#[tokio::test]
async fn a_slow_download_is_not_cut_short() {
    let server = scripted(false, |_| reply("200 OK", "", "a|b|c|d|e|f")).await;
    assert_eq!(fetch(&drive(&server.url, PASSWORD), "a.epub").await.unwrap(), b"a|b|c|d|e|f");
}

#[tokio::test]
async fn bad_redirects_end_with_an_error() {
    let server = scripted(false, |target| match target {
        "/loop.epub" => sent_to("/loop.epub"),
        "/file.epub" => sent_to("file:///etc/passwd"),
        "/nowhere.epub" => reply("302 Found", "", ""),
        "/expired" => reply("401 Unauthorized", "", ""),
        _ => sent_to("/expired"),
    })
    .await;
    let drive = drive(&server.url, PASSWORD);
    for path in ["loop.epub", "file.epub", "nowhere.epub"] {
        assert!(matches!(fetch(&drive, path).await, Err(RemoteError::Protocol(_))), "{path}");
    }
    // The link was refused, not the password.
    assert!(matches!(fetch(&drive, "book.epub").await, Err(RemoteError::Forbidden)));
}

#[tokio::test]
async fn says_why_the_drive_refused() {
    let server = DavServer::start().await;
    server.put_file("closed/a.epub", b"x");
    server.reject_lists("closed", Some(403));
    assert!(matches!(drive(&server.url(), "wrong").list("").await, Err(RemoteError::Auth)));
    let drive = drive(&server.url(), PASSWORD);
    assert!(matches!(drive.list("closed").await, Err(RemoteError::Forbidden)));
    assert!(matches!(fetch(&drive, "gone.epub").await, Err(RemoteError::NotFound)));
    server.throttle_next(2, None);
    assert!(matches!(drive.list("").await, Err(RemoteError::Throttled { .. })));
    server.set_offline(true);
    assert!(matches!(drive.list("").await, Err(RemoteError::Offline(_))));
}

#[tokio::test]
async fn a_cut_download_goes_on_only_if_the_file_is_the_same() {
    let server = DavServer::start().await;
    let first: Vec<u8> = (0..60_000u32).map(|i| i as u8).collect();
    server.put_file("a.epub", &first);
    let drive = drive(&server.url(), PASSWORD);
    let fingerprint = drive.stat("a.epub").await.unwrap().unwrap().fingerprint();
    let mut sink = Sink::default();
    server.cut_next_get_after(20_000);
    let error = drive.download("a.epub", 0, None, CAP, &mut sink).await.unwrap_err();
    assert!(matches!(error, RemoteError::Interrupted(_)), "{error:?}");
    let kept = sink.0.len();
    assert!(kept > 0 && kept < first.len());

    let mut again = Sink(sink.0.clone());
    let outcome =
        drive.download("a.epub", kept as u64, Some(&fingerprint), CAP, &mut again).await.unwrap();
    assert!(outcome.resumed);
    assert_eq!(again.0, first);

    server.put_file("a.epub", b"another edition");
    let outcome =
        drive.download("a.epub", kept as u64, Some(&fingerprint), CAP, &mut sink).await.unwrap();
    assert!(!outcome.resumed);
    assert_eq!(sink.0, b"another edition");
}

#[tokio::test]
async fn a_silent_drive_is_given_up_on_and_a_large_file_is_refused() {
    let silent =
        scripted(true, |_| "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npart".into()).await;
    let started = std::time::Instant::now();
    let error = fetch(&drive(&silent.url, PASSWORD), "a.epub").await.unwrap_err();
    assert!(matches!(error, RemoteError::Interrupted(_)), "{error:?}");
    assert!(started.elapsed() < Duration::from_secs(10));

    // Not even a first word: asked once, or the reader waits through every try.
    let mute = scripted(true, |_| String::new()).await;
    let error = drive(&mute.url, PASSWORD).list("").await.unwrap_err();
    assert!(matches!(error, RemoteError::Offline(_)), "{error:?}");
    assert_eq!(mute.heads.lock().unwrap().len(), 1);

    let large =
        scripted(false, |_| "HTTP/1.1 200 OK\r\nContent-Length: 9999999\r\n\r\n".into()).await;
    assert!(matches!(
        fetch(&drive(&large.url, PASSWORD), "a.epub").await,
        Err(RemoteError::TooLarge { size: 9_999_999, .. })
    ));
}

#[tokio::test]
async fn no_account_sends_no_sign_in() {
    let server = scripted(false, |_| multistatus(&[("/", true)])).await;
    LibraryDrive::new(&server.url, "", "", true).unwrap().list("").await.unwrap();
    assert!(!server.heads.lock().unwrap()[0].contains("authorization"));
}

#[test]
fn a_web_pages_address_is_refused() {
    for address in ["https://nas.example/#/dav", "https://nas.example/dav?x=1"] {
        let made = LibraryDrive::new(address, USER, PASSWORD, false);
        assert!(matches!(made, Err(RemoteError::Config(_))), "{address}");
    }
}

#[test]
fn plain_http_needs_the_users_word() {
    let made =
        |accepted| LibraryDrive::new("http://192.168.1.20:5244/dav", USER, PASSWORD, accepted);
    assert!(matches!(made(false), Err(RemoteError::Config(_))));
    let drive = made(true).unwrap();
    assert!(!format!("{drive:?}").contains(PASSWORD));
}
