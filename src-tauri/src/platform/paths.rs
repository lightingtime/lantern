//! Where this build keeps its files on each OS.
//!
//! These run before an `AppHandle` exists (plugin registration) or outside
//! Tauri entirely (`lantern mcp`), so they are computed from the environment
//! rather than asked of Tauri's path resolver.

use std::path::{Component, Path, PathBuf};

const RELEASE_IDENTIFIER: &str = "com.klaragraff.lantern";

/// The bundle identifier this build is packaged under. A Mac test build has
/// one of its own (`scripts/tauri.mjs`); every other build has the released
/// app's.
pub fn bundle_identifier() -> &'static str {
    env!("LANTERN_IDENTIFIER")
}

/// Whether this build is a separate app from the released one. Such a build
/// keeps away from everything that belongs to the released app by name rather
/// than by folder: its iCloud container, its keychain items, its entry in
/// other apps' settings.
pub fn is_separate_app() -> bool {
    bundle_identifier() != RELEASE_IDENTIFIER
}

/// The bundle identifier this build should use for OS-scoped paths
/// (logs, app_data). Adds the `-dev` suffix in debug builds so a
/// `pnpm tauri dev` session doesn't pollute the production log dir or
/// app-data dir the released app uses. Mirrors the dev-suffix logic
/// already in the setup() callback for `app_data_dir`.
fn bundle_identifier_for_build() -> &'static str {
    data_identifier(cfg!(debug_assertions), bundle_identifier())
}

fn data_identifier(debug: bool, identifier: &'static str) -> &'static str {
    if debug {
        "com.klaragraff.lantern-dev"
    } else {
        identifier
    }
}

/// Whether a debug build keeps its data beside the release build's, in a
/// `com.klaragraff.lantern-dev` directory, so `tauri dev` never touches real
/// data. Not on Android: the app may only write inside its own package
/// directory, and a sibling `-dev` directory is outside the sandbox, so
/// creating it would fail the launch.
pub fn separate_dev_data_dir() -> bool {
    cfg!(debug_assertions) && !cfg!(target_os = "android")
}

/// Resolve the OS-conventional log directory for *this* build.
///
/// Single source of truth used by both plugin registration (the file
/// target) and the `reveal_logs` Tauri command, so they can never drift
/// apart. We construct the path from `HOME` / `LOCALAPPDATA` /
/// `XDG_DATA_HOME` directly (not `app.path().app_log_dir()`) because
/// `app_log_dir()` derives from `tauri.conf.json::identifier` with no
/// dev/prod suffix, and the plugin builder runs before an `AppHandle`
/// exists anyway.
///
/// Platform layout matches `tauri-plugin-log::TargetKind::LogDir`'s
/// documented defaults, with the identifier dev-suffixed in debug.
///
/// The first arm is keyed on the vendor, not the OS. iOS is `target_os = "ios"`
/// and would otherwise fall into the `unix` arm written for desktop Linux,
/// producing a hidden `$HOME/.local/share/...` directory inside the app
/// container — writable, so it fails silently rather than loudly. On iOS `$HOME`
/// is the sandbox container root, so `$HOME/Library/Logs/<id>` is the correct
/// container-relative path.
pub fn resolve_log_dir() -> PathBuf {
    let identifier = bundle_identifier_for_build();

    #[cfg(target_vendor = "apple")]
    {
        env_dir("HOME").join("Library/Logs").join(identifier)
    }
    #[cfg(target_os = "windows")]
    {
        env_dir("LOCALAPPDATA").join(identifier).join("logs")
    }
    #[cfg(target_os = "android")]
    {
        let _ = identifier;
        android_data_dir().join("logs")
    }
    #[cfg(all(unix, not(target_vendor = "apple"), not(target_os = "android")))]
    {
        xdg_data_home().join(identifier).join("logs")
    }
}

/// Read a directory path from the environment, falling back to a writable temp
/// location instead of panicking.
///
/// These helpers run during plugin registration — before the log file target
/// exists — so a panic here produces a launch crash with no window and no log
/// entry explaining it. A wrong-but-writable directory is recoverable and
/// visible (data does not persist across runs); an unexplained abort is not.
#[cfg(any(target_vendor = "apple", target_os = "windows"))]
fn env_dir(key: &str) -> PathBuf {
    std::env::var_os(key)
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

/// Android sets no `HOME`, so the desktop arm would land in `temp_dir()`
/// (`/data/local/tmp`, not writable by apps). The app's private data dir is
/// `/data/user/<user>/<package>`, the same directory `app.path().app_data_dir()`
/// returns there (`Context.getDataDir()`). The user is the Android user the
/// process runs as (0 for the owner; a work profile, Secure Folder or second
/// user has another), which is the process uid divided by 100000; the package
/// name comes from the process name.
#[cfg(target_os = "android")]
fn android_data_dir() -> PathBuf {
    use std::os::unix::fs::MetadataExt;
    let package = std::fs::read("/proc/self/cmdline")
        .ok()
        .and_then(|raw| {
            let name = raw.split(|b| *b == 0).next()?.to_vec();
            let name = String::from_utf8(name).ok()?;
            let name = name.split(':').next()?.to_string();
            (!name.is_empty()).then_some(name)
        })
        .unwrap_or_else(|| "com.klaragraff.lantern".to_string());
    let user = std::fs::metadata("/proc/self")
        .map(|meta| meta.uid() / 100_000)
        .unwrap_or(0);
    PathBuf::from(format!("/data/user/{user}")).join(package)
}

#[cfg(all(unix, not(target_vendor = "apple"), not(target_os = "android")))]
fn xdg_data_home() -> PathBuf {
    std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
        .unwrap_or_else(std::env::temp_dir)
}

/// Resolve the OS-conventional **app-data** directory for this build.
/// Mirrors what `tauri::path::app_data_dir()` would return for the
/// active bundle identifier (dev-suffixed in debug). Used by the
/// `lantern mcp` stdio subcommand which runs outside the Tauri runtime
/// and has no `AppHandle` to ask.
///
/// Platform layout:
/// - macOS/iOS: `$HOME/Library/Application Support/<identifier>`
/// - Windows:   `%APPDATA%\<identifier>` (Roaming)
/// - Linux:     `$XDG_DATA_HOME/<identifier>` or `$HOME/.local/share/<identifier>`
/// - Android:   `/data/user/<user>/<package>` (no `-dev` suffix; see `separate_dev_data_dir`)
///
/// The Apple arm covers iOS deliberately, and matching `app_data_dir()` there is
/// load-bearing rather than incidental: `dirs` (which Tauri's path resolver uses)
/// gates its `mac` module on `any(target_os = "macos", target_os = "ios")` and
/// resolves `data_dir()` to `$HOME/Library/Application Support` on both. Since
/// `$HOME` is the sandbox container root on iOS, this function and
/// `app.path().app_data_dir()` agree by construction. Letting iOS fall into the
/// `unix` arm instead would split app data across two roots — one of them outside
/// the `$APPDATA/**` asset-protocol scope.
pub fn resolve_app_data_dir() -> PathBuf {
    let identifier = bundle_identifier_for_build();

    let dir = {
        #[cfg(target_vendor = "apple")]
        {
            env_dir("HOME")
                .join("Library/Application Support")
                .join(identifier)
        }
        #[cfg(target_os = "windows")]
        {
            env_dir("APPDATA").join(identifier)
        }
        #[cfg(target_os = "android")]
        {
            let _ = identifier;
            android_data_dir()
        }
        #[cfg(all(unix, not(target_vendor = "apple"), not(target_os = "android")))]
        {
            xdg_data_home().join(identifier)
        }
    };

    assert_not_real_user_data_dir(&dir);
    dir
}

/// Real-user data root guarded during test runs.
#[derive(Debug, Clone)]
struct GuardedRoot {
    path: PathBuf,
    is_dev: bool,
}

fn env_truthy(key: &str) -> bool {
    std::env::var(key)
        .map(|v| {
            let trimmed = v.trim();
            !trimmed.is_empty() && !matches!(trimmed.to_ascii_lowercase().as_str(), "0" | "false")
        })
        .unwrap_or(false)
}

/// Whether this process is executing tests and must refuse real user data paths.
///
/// Always `false` in release builds without `cfg(test)`, so production
/// binaries never run the guard or change behavior.
fn is_test_environment() -> bool {
    if cfg!(test) {
        return true;
    }
    if cfg!(debug_assertions) {
        return env_truthy("LANTERN_TEST") || std::env::var_os("RUST_TEST_THREADS").is_some();
    }
    false
}

/// Ephemeral CI runners (e.g. Windows runners where `SHGetKnownFolderPath`
/// ignores `APPDATA` or macOS `open -a` jobs) may opt in to using the runner's
/// own `-dev` directory. Production identifiers are never allowed.
fn allow_ephemeral_ci_dev_dir() -> bool {
    env_truthy("LANTERN_E2E_ALLOW_RUNNER_DEV_DIR")
        && (env_truthy("CI") || env_truthy("GITHUB_ACTIONS"))
}

/// Resolve the OS account's real home directory without being fooled by a
/// test-overridden `HOME` environment variable.
#[cfg(unix)]
fn real_home_dir() -> Option<PathBuf> {
    use std::ffi::CStr;
    use std::os::unix::ffi::OsStrExt;

    let uid = unsafe { libc::getuid() };
    let mut buf = vec![0u8; 4096];
    for _ in 0..4 {
        let mut pwd = std::mem::MaybeUninit::<libc::passwd>::zeroed();
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        // SAFETY: `pwd`, `buf`, and `result` are valid writable pointers of the
        // sizes passed to `getpwuid_r`, which is thread-safe.
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                pwd.as_mut_ptr(),
                buf.as_mut_ptr().cast::<libc::c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == 0 {
            if result.is_null() {
                break;
            }
            // SAFETY: `rc == 0` and `result` is non-null, so `pwd` was
            // initialized and `pw_dir` points into `buf` (NUL-terminated).
            let pwd = unsafe { pwd.assume_init() };
            if !pwd.pw_dir.is_null() {
                let cstr = unsafe { CStr::from_ptr(pwd.pw_dir) };
                let bytes = cstr.to_bytes();
                if !bytes.is_empty() {
                    return Some(PathBuf::from(std::ffi::OsStr::from_bytes(bytes)));
                }
            }
            break;
        }
        if rc == libc::ERANGE {
            buf.resize(buf.len() * 2, 0);
            continue;
        }
        break;
    }

    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|home| !is_under_temp_dir(home))
}

#[cfg(target_os = "windows")]
fn real_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .filter(|home| !is_under_temp_dir(home))
}

#[cfg(not(any(unix, target_os = "windows")))]
fn real_home_dir() -> Option<PathBuf> {
    None
}

fn is_under_temp_dir(path: &Path) -> bool {
    let temp = std::env::temp_dir();
    is_same_or_descendant(
        path,
        &temp,
        cfg!(any(target_os = "macos", target_os = "windows")),
    )
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !matches!(
                    out.components().next_back(),
                    None | Some(Component::RootDir | Component::Prefix(_))
                ) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(stripped) = out.strip_prefix("/private") {
            let candidate = Path::new("/").join(stripped);
            if matches!(
                stripped.components().next(),
                Some(Component::Normal(first)) if first == "Users" || first == "var" || first == "tmp"
            ) {
                return candidate;
            }
        }
    }
    out
}

fn component_eq(a: Component<'_>, b: Component<'_>, case_insensitive: bool) -> bool {
    if !case_insensitive {
        return a == b;
    }
    match (a, b) {
        (Component::Normal(x), Component::Normal(y)) => x
            .to_string_lossy()
            .eq_ignore_ascii_case(&y.to_string_lossy()),
        (Component::Prefix(x), Component::Prefix(y)) => x
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&y.as_os_str().to_string_lossy()),
        _ => a == b,
    }
}

fn is_same_or_descendant(candidate: &Path, root: &Path, case_insensitive: bool) -> bool {
    let candidate = normalize_lexical(candidate);
    let root = normalize_lexical(root);
    let mut root_iter = root.components().peekable();
    if root_iter.peek().is_none() {
        return false;
    }
    let mut cand_iter = candidate.components();
    for root_comp in root_iter {
        let Some(cand_comp) = cand_iter.next() else {
            return false;
        };
        if !component_eq(cand_comp, root_comp, case_insensitive) {
            return false;
        }
    }
    true
}

fn canonicalize_existing_prefix(path: &Path) -> Option<PathBuf> {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return Some(canon);
    }
    let mut tail = Vec::new();
    let mut cursor = path;
    while let Some(parent) = cursor.parent() {
        if let Some(name) = cursor.file_name() {
            tail.push(name.to_os_string());
        }
        if !parent.as_os_str().is_empty() {
            if let Ok(mut canon) = std::fs::canonicalize(parent) {
                for segment in tail.into_iter().rev() {
                    canon.push(segment);
                }
                return Some(canon);
            }
        }
        cursor = parent;
    }
    None
}

fn real_user_data_roots() -> Vec<GuardedRoot> {
    let mut roots = Vec::new();
    let app_names: [(&str, bool); 3] = [
        ("com.klaragraff.lantern", false),
        ("com.klaragraff.lantern-dev", true),
        ("Lantern", false),
    ];

    #[cfg(target_os = "macos")]
    if let Some(home) = real_home_dir() {
        let library = home.join("Library");
        for (name, is_dev) in app_names {
            for parent in [
                "Application Support",
                "Caches",
                "Containers",
                "WebKit",
                "Logs",
                "Preferences",
            ] {
                roots.push(GuardedRoot {
                    path: library.join(parent).join(name),
                    is_dev,
                });
            }
            roots.push(GuardedRoot {
                path: library.join("Preferences").join(format!("{name}.plist")),
                is_dev,
            });
        }
        roots.push(GuardedRoot {
            path: library
                .join("Mobile Documents")
                .join("iCloud~com~klaragraff~lantern"),
            is_dev: false,
        });
    }

    #[cfg(target_os = "windows")]
    {
        let mut bases = Vec::new();
        for key in ["APPDATA", "LOCALAPPDATA"] {
            if let Some(dir) = std::env::var_os(key).map(PathBuf::from) {
                if !is_under_temp_dir(&dir) {
                    bases.push(dir);
                }
            }
        }
        if let Some(home) = real_home_dir() {
            bases.push(home.join("AppData").join("Roaming"));
            bases.push(home.join("AppData").join("Local"));
        }
        for base in bases {
            for (name, is_dev) in app_names {
                roots.push(GuardedRoot {
                    path: base.join(name),
                    is_dev,
                });
            }
        }
    }

    #[cfg(all(unix, not(target_vendor = "apple"), not(target_os = "android")))]
    {
        let mut bases = Vec::new();
        for key in ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"] {
            if let Some(dir) = std::env::var_os(key).map(PathBuf::from) {
                if !is_under_temp_dir(&dir) {
                    bases.push(dir);
                }
            }
        }
        if let Some(home) = real_home_dir() {
            bases.push(home.join(".local/share"));
            bases.push(home.join(".config"));
            bases.push(home.join(".cache"));
        }
        for base in bases {
            for (name, is_dev) in app_names {
                roots.push(GuardedRoot {
                    path: base.join(name),
                    is_dev,
                });
            }
            roots.push(GuardedRoot {
                path: base.join("lantern"),
                is_dev: false,
            });
        }
    }

    #[cfg(any(target_os = "ios", target_os = "android"))]
    let _ = app_names;

    roots
}

fn find_matching_root(
    path: &Path,
    roots: &[GuardedRoot],
    allow_dev: bool,
    case_insensitive: bool,
) -> Option<PathBuf> {
    let absolute = if path.is_relative() {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    } else {
        path.to_path_buf()
    };
    let mut candidates = vec![normalize_lexical(&absolute)];
    if let Some(canon) = canonicalize_existing_prefix(&absolute) {
        candidates.push(normalize_lexical(&canon));
    }
    for candidate in &candidates {
        for root in roots {
            if root.is_dev && allow_dev {
                continue;
            }
            if is_same_or_descendant(candidate, &root.path, case_insensitive) {
                return Some(root.path.clone());
            }
        }
    }
    None
}

/// Panic in test environments if `path` falls inside a real Lantern user data
/// directory (app data, caches, logs, preferences, containers, WebKit, or
/// iCloud sync folder). No-op in production release builds.
pub fn assert_not_real_user_data_dir(path: &Path) {
    if !is_test_environment() {
        return;
    }
    let roots = real_user_data_roots();
    let allow_dev = allow_ephemeral_ci_dev_dir();
    let case_insensitive = cfg!(any(target_os = "macos", target_os = "windows"));
    if let Some(matched) = find_matching_root(path, &roots, allow_dev, case_insensitive) {
        panic!(
            "Refusing to access real Lantern user data path during tests: {} (matched {}). \
             Point tests at a temporary directory (tempfile::TempDir or isolated HOME) instead.",
            path.display(),
            matched.display(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::resolve_log_dir;

    /// `pnpm tauri dev` and a packaged release build must not write to
    /// the same log file. The helper appends `-dev` to the bundle
    /// identifier under `cfg(debug_assertions)` so the two layouts are
    /// physically isolated. `cfg!(debug_assertions)` is fixed per-build,
    /// so only one branch is meaningfully exercised per `cargo test`
    /// invocation — but both branches compile, and the assertion picks
    /// the right expected value for the build being tested.
    #[test]
    fn resolve_log_dir_uses_dev_suffix_in_debug() {
        let dir = resolve_log_dir();
        let expected_id = if cfg!(debug_assertions) {
            "com.klaragraff.lantern-dev"
        } else {
            "com.klaragraff.lantern"
        };
        let dir_str = dir.to_string_lossy().to_string();
        assert!(
            dir_str.contains(expected_id),
            "log dir {dir_str} should contain {expected_id} for this build",
        );
        // Guard against the dev path accidentally landing under the
        // prod identifier (e.g. if someone changes the suffix logic).
        // In debug builds, the prod-only id must not appear in the
        // path UNLESS it's the substring of the dev id itself.
        if cfg!(debug_assertions) {
            let stripped = dir_str.replace("com.klaragraff.lantern-dev", "");
            assert!(
                !stripped.contains("com.klaragraff.lantern"),
                "debug build log dir {dir_str} leaks the prod identifier outside the -dev suffix",
            );
        }
    }

    /// A library that moved would look lost: the released app's folder name
    /// must never change with how the app is built.
    #[test]
    fn the_release_keeps_its_data_folder_and_a_test_build_has_its_own() {
        use super::{bundle_identifier, data_identifier, is_separate_app};
        assert_eq!(bundle_identifier(), "com.klaragraff.lantern");
        assert!(!is_separate_app());
        assert_eq!(
            data_identifier(false, bundle_identifier()),
            "com.klaragraff.lantern"
        );
        assert_eq!(
            data_identifier(false, "com.klaragraff.lantern.test"),
            "com.klaragraff.lantern.test"
        );
        for identifier in ["com.klaragraff.lantern", "com.klaragraff.lantern.test"] {
            assert_eq!(
                data_identifier(true, identifier),
                "com.klaragraff.lantern-dev"
            );
        }
    }

    #[test]
    fn guard_matches_all_real_user_data_locations_and_allows_tempdirs() {
        use super::{find_matching_root, GuardedRoot};
        use std::path::Path;

        let fake_home = Path::new("/Users/example");
        let lib = fake_home.join("Library");
        let roots = vec![
            GuardedRoot {
                path: lib.join("Application Support/com.klaragraff.lantern"),
                is_dev: false,
            },
            GuardedRoot {
                path: lib.join("Application Support/com.klaragraff.lantern-dev"),
                is_dev: true,
            },
            GuardedRoot {
                path: lib.join("Application Support/Lantern"),
                is_dev: false,
            },
            GuardedRoot {
                path: lib.join("Caches/com.klaragraff.lantern"),
                is_dev: false,
            },
            GuardedRoot {
                path: lib.join("Preferences/com.klaragraff.lantern.plist"),
                is_dev: false,
            },
            GuardedRoot {
                path: lib.join("Containers/com.klaragraff.lantern"),
                is_dev: false,
            },
            GuardedRoot {
                path: lib.join("WebKit/com.klaragraff.lantern"),
                is_dev: false,
            },
            GuardedRoot {
                path: lib.join("Logs/com.klaragraff.lantern"),
                is_dev: false,
            },
            GuardedRoot {
                path: lib.join("Mobile Documents/iCloud~com~klaragraff~lantern"),
                is_dev: false,
            },
        ];

        for forbidden in [
            "/Users/example/Library/Application Support/com.klaragraff.lantern",
            "/Users/example/Library/Application Support/com.klaragraff.lantern/lantern.db",
            "/Users/example/Library/Application Support/com.klaragraff.lantern-dev/secrets.db",
            "/Users/example/Library/Application Support/lantern/cache",
            "/Users/example/Library/Application Support/../Application Support/com.klaragraff.lantern",
            "/Users/example/Library/Caches/com.klaragraff.lantern/WebKit",
            "/Users/example/Library/Preferences/com.klaragraff.lantern.plist",
            "/Users/example/Library/Containers/com.klaragraff.lantern/Data",
            "/Users/example/Library/WebKit/com.klaragraff.lantern/WebsiteData",
            "/Users/example/Library/Logs/com.klaragraff.lantern/lantern.log",
            "/Users/example/Library/Mobile Documents/iCloud~com~klaragraff~lantern/Documents",
        ] {
            assert!(
                find_matching_root(Path::new(forbidden), &roots, false, true).is_some(),
                "expected real user data path to be blocked: {forbidden}",
            );
        }

        // Ephemeral CI dev opt-in only permits `-dev`, never production.
        assert!(find_matching_root(
            Path::new("/Users/example/Library/Application Support/com.klaragraff.lantern-dev"),
            &roots,
            true,
            true,
        )
        .is_none());
        assert!(find_matching_root(
            Path::new("/Users/example/Library/Application Support/com.klaragraff.lantern"),
            &roots,
            true,
            true,
        )
        .is_some());

        // Temp dirs and unrelated paths are allowed.
        for allowed in [
            "/tmp/lantern-e2e/Library/Application Support/com.klaragraff.lantern-dev",
            "/var/folders/aa/bb/T/.tmp123/Library/Application Support/com.klaragraff.lantern",
            "/Users/example/Library/Application Support/com.klaragraff.lantern-unrelated",
            "/Users/example/projects/lantern/src-tauri",
        ] {
            assert!(
                find_matching_root(Path::new(allowed), &roots, false, true).is_none(),
                "expected isolated path to be allowed: {allowed}",
            );
        }
    }

    #[test]
    fn guard_allows_tempdir_in_db_and_secrets() {
        let dir = tempfile::TempDir::new().unwrap();
        let nested = dir
            .path()
            .join("Library/Application Support/com.klaragraff.lantern-dev");
        super::assert_not_real_user_data_dir(&nested);
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    #[should_panic(expected = "Refusing to access real Lantern user data path")]
    fn guard_panics_on_real_prod_app_data_dir() {
        let root = super::real_user_data_roots()
            .into_iter()
            .find(|r| !r.is_dev)
            .expect("host OS must expose at least one guarded production root");
        super::assert_not_real_user_data_dir(&root.path.join("lantern.db"));
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    #[should_panic(expected = "Refusing to access real Lantern user data path")]
    fn db_init_panics_on_real_user_data_dir() {
        let root = super::real_user_data_roots()
            .into_iter()
            .find(|r| !r.is_dev)
            .expect("host OS must expose at least one guarded production root");
        let _ = crate::db::Db::init(&root.path);
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    #[should_panic(expected = "Refusing to access real Lantern user data path")]
    fn secrets_init_panics_on_real_user_data_dir() {
        let root = super::real_user_data_roots()
            .into_iter()
            .find(|r| !r.is_dev)
            .expect("host OS must expose at least one guarded production root");
        let _ = crate::secrets::Secrets::init(&root.path);
    }
}
