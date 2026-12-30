use super::format::{
    decode_txt, detect_import_format, html_to_text, markdown_to_text, source_sha256,
    unsupported_format, ImportFormat,
};
use super::pdf::extract_pdf;
use super::query::resolve_book_paths;
use super::text_prepare::{
    legacy_prepared_document_path, prepared_document_backup_path, prepared_document_path,
    prepared_document_temporary_path,
};
use super::*;
use crate::sync::events::{BookSourcePayload, HighlightPayload};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

/// Sanitize a book title into a safe filename slug.
/// Keeps alphanumeric, spaces (→ hyphens), and common punctuation, then truncates.
pub(super) fn slugify(title: &str) -> String {
    let slug: String = title
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == ' ' || c == '-' || c == '_' {
                c
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-")
        .to_lowercase();
    // Truncate to ~60 bytes at a word boundary, but never slice into
    // a multi-byte UTF-8 character. Naive `slug[..60]` panics on
    // non-ASCII titles (e.g. CJK) where byte 60 lands mid-codepoint —
    // which surfaces as `import_book` returning a command-runtime
    // panic the UI sees as "spinner forever". `floor_char_boundary`
    // walks back to the previous char start.
    if slug.len() <= 60 {
        slug
    } else {
        let cut = floor_char_boundary(&slug, 60);
        let head = &slug[..cut];
        head.rfind('-').map_or(head, |i| &head[..i]).to_string()
    }
}

/// Largest valid char-boundary `<= max_bytes`. Stable equivalent of
/// `str::floor_char_boundary` (which is still nightly-only as of
/// rustc 1.85). Walks at most 3 bytes back since UTF-8 codepoints are
/// at most 4 bytes wide.
pub(super) fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    let mut i = max_bytes.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// Build a human-readable filename: `{slug}_{short-id}.{ext}`
pub(super) fn book_filename(title: &str, book_id: &str, ext: &str) -> String {
    let slug = slugify(title);
    let short_id = &book_id[..book_id.len().min(8)]; // first 8 chars of UUID
    if slug.is_empty() {
        format!("{}.{}", book_id, ext)
    } else {
        format!("{}_{}.{}", slug, short_id, ext)
    }
}

/// Build a content-distinct filename for an in-place book file replacement:
/// `{slug}_{short-id}_{short-hash}.{ext}` so synced clouds treat the updated
/// edition as a fresh blob rather than racing an existing file handle.
fn book_filename_with_hash(title: &str, book_id: &str, source_sha256: &str, ext: &str) -> String {
    let slug = slugify(title);
    let short_id = &book_id[..book_id.len().min(8)];
    let short_hash = &source_sha256[..source_sha256.len().min(8)];
    if slug.is_empty() {
        format!("{}_{}.{}", book_id, short_hash, ext)
    } else {
        format!("{}_{}_{}.{}", slug, short_id, short_hash, ext)
    }
}

struct ImportFileCleanup {
    paths: Vec<PathBuf>,
    committed: bool,
}

impl ImportFileCleanup {
    fn new(paths: impl IntoIterator<Item = PathBuf>) -> Self {
        Self {
            paths: paths.into_iter().collect(),
            committed: false,
        }
    }

    fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for ImportFileCleanup {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        for path in &self.paths {
            match fs::remove_file(path) {
                Ok(()) => log::info!("import_book: rolled back file {}", path.display()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => log::warn!(
                    "import_book: failed to roll back file {}: {error}",
                    path.display()
                ),
            }
        }
    }
}

/// One format's import on its own, without the look at the shelf: for tests
/// and the real-window checks' seeding phases. The app goes through
/// `do_import_from_path`.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn do_import_epub(file_path: &str, db: &Db, sync: &SyncWriter) -> AppResult<Book> {
    import_epub(file_path, source_sha256(Path::new(file_path))?, db, sync)
}

/// The import itself, given the file's hash (`do_import_from_path` has it
/// already, from checking the shelf).
fn import_epub(
    file_path: &str,
    source_sha256: String,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    let data_dir = db
        .data_dir
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .clone();
    let books_dir = data_dir.join("books");

    let book_id = uuid::Uuid::new_v4().to_string();
    let src = std::path::Path::new(file_path);

    let metadata = epub::extract_metadata(src).inspect_err(|e| {
        log::error!("import_book: extract_metadata failed for {file_path}: {e}")
    })?;
    let pages = epub::count_chapters(src)
        .inspect_err(|e| log::error!("import_book: count_chapters failed for {file_path}: {e}"))?
        as i32;

    let filename = book_filename(&metadata.title, &book_id, "epub");
    let dest = books_dir.join(&filename);
    let cleanup = ImportFileCleanup::new([dest.clone()]);
    fs::copy(src, &dest)?;

    let now = crate::time::now_ms();
    let rel_file_path = format!("books/{}", filename);

    let mut book = Book {
        id: book_id,
        title: metadata.title,
        author: metadata.author,
        description: metadata.description,
        cover_path: None,
        file_path: rel_file_path.clone(),
        format: "epub".to_string(),
        source_format: Some("epub".to_string()),
        render_format: Some("epub".to_string()),
        source_file_path: Some(rel_file_path.clone()),
        source_sha256: Some(source_sha256),
        conversion_version: 0,
        preparation_state: default_preparation_state(),
        preparation_error: None,
        language: None,
        genre: None,
        pages: Some(pages),
        status: "unread".to_string(),
        progress: 0,
        current_cfi: None,
        created_at: now,
        updated_at: now,
        available: true,
        file_missing: false,
        has_cover: false,
        cover_thumb: None,
        cover_data: None,
    };

    // `original_title`/`original_author` capture what this import actually
    // used (dc:title/dc:creator, or the fallback) so a future "revert AI
    // cleanup" action has a baseline that doesn't require re-parsing the
    // source file.
    let (original_title, original_author) = (book.title.clone(), book.author.clone());
    do_insert_book(
        &mut book,
        metadata.cover_data,
        db,
        sync,
        LocalOnlyColumns {
            language: metadata.language.as_deref(),
            original_title: Some(original_title.as_str()),
            original_author: Some(original_author.as_str()),
        },
    )?;
    cleanup.commit();

    log::info!(
        "import_book: complete id={} title={:?}",
        book.id,
        book.title
    );
    Ok(book)
}

/// One format's import on its own, without the look at the shelf: for tests
/// and the real-window checks' seeding phases. The app goes through
/// `do_import_from_path`.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn do_import_text(
    file_path: &str,
    source_format: &str,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    let source_hash = source_sha256(Path::new(file_path))?;
    import_text(file_path, source_hash, source_format, db, sync)
}

fn import_text(
    file_path: &str,
    source_hash: String,
    source_format: &str,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    let source = Path::new(file_path);
    let title = source
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("Untitled")
        .trim();
    let title = if title.is_empty() { "Untitled" } else { title };
    let data_dir = db
        .data_dir
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .clone();
    let sources_dir = data_dir.join("sources");
    fs::create_dir_all(&sources_dir)?;
    let book_id = uuid::Uuid::new_v4().to_string();
    let source_extension = source
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("txt")
        .to_ascii_lowercase();
    let source_filename = book_filename(title, &book_id, &source_extension);
    let source_path = sources_dir.join(&source_filename);
    let cleanup = ImportFileCleanup::new([source_path.clone()]);
    fs::copy(source, &source_path)?;
    let now = crate::time::now_ms();
    let mut book = Book {
        id: book_id,
        title: title.to_string(),
        author: "Unknown Author".to_string(),
        description: None,
        cover_path: None,
        file_path: format!("sources/{source_filename}"),
        format: "text".to_string(),
        source_format: Some(source_format.to_string()),
        render_format: Some("text".to_string()),
        source_file_path: Some(format!("sources/{source_filename}")),
        source_sha256: Some(source_hash),
        conversion_version: TEXT_DOCUMENT_VERSION,
        preparation_state: "pending".to_string(),
        preparation_error: None,
        language: None,
        genre: None,
        pages: None,
        status: "unread".to_string(),
        progress: 0,
        current_cfi: None,
        created_at: now,
        updated_at: now,
        available: true,
        file_missing: false,
        has_cover: false,
        cover_thumb: None,
        cover_data: None,
    };
    // Plain text/markdown/html sources have no embedded title/author/language
    // metadata to read, so this import leaves the new original_*/language
    // columns NULL rather than manufacturing a baseline that isn't real.
    do_insert_book(&mut book, None, db, sync, LocalOnlyColumns::default())?;
    cleanup.commit();
    Ok(book)
}

fn import_native(
    file_path: &str,
    source_sha256: String,
    format: ImportFormat,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    let source = Path::new(file_path);
    let extension = format
        .native_extension(source)
        .ok_or_else(unsupported_format)?;
    // AZW/AZW3 share Foliate's MOBI parser but keep their source extension so
    // the stored filename and the File handed to the reader remain faithful.
    let source_format = if format == ImportFormat::Mobi {
        extension.clone()
    } else {
        format.source_name().to_string()
    };
    // MOBI-family sources are normalized to EPUB in the background when a
    // conversion backend is present, unlocking selection and the AI tools on
    // top of it. Without a backend they keep today's native (read-only)
    // foliate path unchanged — graceful degradation, no regression.
    let convert_to_epub =
        format == ImportFormat::Mobi && conversion_backend_available(&source_format);
    // A MOBI-family file names its title, authors and cover itself (EXTH);
    // the file name is only the fallback. Read before the copy so the stored
    // file is named after the book.
    let embedded = if format == ImportFormat::Mobi {
        super::mobi_meta::extract_metadata(source).unwrap_or_default()
    } else {
        Default::default()
    };
    let stem = source
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("Untitled")
        .trim();
    let title = embedded
        .title
        .as_deref()
        .unwrap_or(if stem.is_empty() { "Untitled" } else { stem });
    let data_dir = db
        .data_dir
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .clone();
    let books_dir = data_dir.join("books");
    fs::create_dir_all(&books_dir)?;
    let book_id = uuid::Uuid::new_v4().to_string();
    let filename = book_filename(title, &book_id, &extension);
    let final_path = books_dir.join(&filename);
    let cleanup = ImportFileCleanup::new([final_path.clone()]);
    fs::copy(source, &final_path)?;
    let now = crate::time::now_ms();
    let mut book = Book {
        id: book_id,
        title: title.to_string(),
        author: embedded
            .author
            .clone()
            .unwrap_or_else(|| "Unknown Author".to_string()),
        description: embedded.description.clone(),
        cover_path: None,
        file_path: format!("books/{filename}"),
        format: source_format.clone(),
        source_format: Some(source_format.clone()),
        render_format: Some(if convert_to_epub {
            "epub".to_string()
        } else {
            source_format
        }),
        source_file_path: Some(format!("books/{filename}")),
        source_sha256: Some(source_sha256),
        conversion_version: if convert_to_epub {
            CONVERSION_VERSION
        } else {
            0
        },
        preparation_state: if convert_to_epub {
            "pending".to_string()
        } else {
            default_preparation_state()
        },
        preparation_error: None,
        language: None,
        genre: None,
        pages: None,
        status: "unread".to_string(),
        progress: 0,
        current_cfi: None,
        created_at: now,
        updated_at: now,
        available: true,
        file_missing: false,
        has_cover: false,
        cover_thumb: None,
        cover_data: None,
    };
    // FB2/FBZ/CBZ sources aren't EPUB containers the `epub` crate can read,
    // so they keep the file-stem title for now. MOBI-family files carried
    // theirs above, read from the file itself rather than from the EPUB a
    // conversion makes later on a background thread (convert_prepare.rs).
    do_insert_book(
        &mut book,
        embedded.cover_data,
        db,
        sync,
        LocalOnlyColumns::default(),
    )?;
    cleanup.commit();
    Ok(book)
}

/// One format's import on its own, without the look at the shelf: for tests
/// and the real-window checks' seeding phases. The app goes through
/// `do_import_from_path`.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn do_import_pdf(file_path: &str, db: &Db, sync: &SyncWriter) -> AppResult<Book> {
    import_pdf(file_path, source_sha256(Path::new(file_path))?, db, sync)
}

fn import_pdf(
    file_path: &str,
    source_sha256: String,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    let data_dir = db
        .data_dir
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .clone();
    let books_dir = data_dir.join("books");
    fs::create_dir_all(&books_dir)?;

    let book_id = uuid::Uuid::new_v4().to_string();
    let src = Path::new(file_path);

    let fallback_title = src
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled");
    // pdfium streams via Read+Seek so memory stays bounded regardless of
    // PDF size; fs::copy then streams the file to its destination. We
    // give up the "read once" optimization on purpose — for a 500MB
    // magazine the byte-buffer pattern would spike RAM, and the OS page
    // cache covers the cost of the second read (fs::copy) anyway.
    let t1 = std::time::Instant::now();
    let extracted = extract_pdf(src, fallback_title);
    let t_extract = t1.elapsed();

    let filename = book_filename(&extracted.title, &book_id, "pdf");
    let dest = books_dir.join(&filename);
    let cleanup = ImportFileCleanup::new([dest.clone()]);
    let t2 = std::time::Instant::now();
    fs::copy(src, &dest)?;
    let t_copy = t2.elapsed();

    let now = crate::time::now_ms();
    let rel_file_path = format!("books/{}", filename);

    let mut book = Book {
        id: book_id,
        title: extracted.title,
        author: extracted.author,
        description: extracted.description,
        cover_path: None,
        file_path: rel_file_path.clone(),
        format: "pdf".to_string(),
        source_format: Some("pdf".to_string()),
        render_format: Some("pdf".to_string()),
        source_file_path: Some(rel_file_path.clone()),
        source_sha256: Some(source_sha256),
        conversion_version: 0,
        preparation_state: default_preparation_state(),
        preparation_error: None,
        language: None,
        genre: None,
        pages: Some(extracted.pages),
        status: "unread".to_string(),
        progress: 0,
        current_cfi: None,
        created_at: now,
        updated_at: now,
        available: true,
        file_missing: false,
        has_cover: false,
        cover_thumb: None,
        cover_data: None,
    };

    // PDF metadata reading already exists in extract_pdf; this ticket only
    // extends the original-value snapshot to EPUB, so PDFs keep NULL here.
    let had_cover = extracted.cover.is_some();
    do_insert_book(
        &mut book,
        extracted.cover,
        db,
        sync,
        LocalOnlyColumns::default(),
    )?;
    cleanup.commit();

    log::info!(
        "import_book: complete id={} title={:?} format=pdf cover={} | extract={:?} copy={:?}",
        book.id,
        book.title,
        had_cover,
        t_extract,
        t_copy,
    );
    Ok(book)
}

/// Columns that are not (yet) part of `Book` or the synced
/// `BookImportPayload` — they are written straight into this device's row.
/// Only EPUB import (the one path that actually reads them) fills these in;
/// every other format leaves them `None` and the columns stay NULL, matching
/// every book imported before they existed.
#[derive(Default)]
struct LocalOnlyColumns<'a> {
    language: Option<&'a str>,
    original_title: Option<&'a str>,
    original_author: Option<&'a str>,
}

/// Insert the imported book. Its embedded cover, if any, is first held to the
/// same 2048-pixel limit as a picked cover; once stored, its thumbnail is
/// written and `book` carries the cover fields the shelf reads.
fn do_insert_book(
    book: &mut Book,
    cover_bytes: Option<Vec<u8>>,
    db: &Db,
    sync: &SyncWriter,
    local: LocalOnlyColumns<'_>,
) -> AppResult<()> {
    let cover_bytes = cover_bytes
        .filter(|bytes| !bytes.is_empty())
        .map(mutate::limit_imported_cover);
    let cover_bytes = cover_bytes.as_deref();
    let device = sync.self_device().to_string();
    let cover_path = cover_bytes.map(|bytes| crate::sync::covers::relative_path(&book.id, bytes));
    sync.with_tx_now(db, |tx, now, events| {
        // The row's clock is the timestamp taken under the write lock, like
        // every other synced write; `created_at` stays the import time.
        book.updated_at = now;
        book.language = local.language.map(str::to_string);
        tx.execute(
            "INSERT INTO books (id, title, author, description, cover_path, file_path, format, source_format, render_format, source_file_path, source_sha256, conversion_version, preparation_state, preparation_error, genre, pages, status, progress, current_cfi, created_at, updated_at, updated_by_device, cover_data, language, original_title, original_author)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26)",
            params![
                book.id,
                book.title,
                book.author,
                book.description,
                cover_path,
                book.file_path,
                book.format,
                book.source_format.as_deref().unwrap_or(&book.format),
                book.render_format.as_deref().unwrap_or(&book.format),
                book.source_file_path,
                book.source_sha256,
                book.conversion_version,
                book.preparation_state,
                book.preparation_error,
                book.genre,
                book.pages,
                book.status,
                book.progress,
                book.current_cfi,
                book.created_at,
                book.updated_at,
                device,
                cover_bytes,
                local.language,
                local.original_title,
                local.original_author,
            ],
        )?;
        events.push(EventBody::BookImport(BookImportPayload {
            id: book.id.clone(),
            title: book.title.clone(),
            author: book.author.clone(),
            description: book.description.clone(),
            cover_path: cover_path.clone(),
            file_path: book.file_path.clone(),
            format: book.format.clone(),
            source_format: book.source_format.clone(),
            render_format: book.render_format.clone(),
            source_file_path: book.source_file_path.clone(),
            source_sha256: book.source_sha256.clone(),
            conversion_version: book.conversion_version,
            genre: book.genre.clone(),
            pages: book.pages,
        }));
        Ok(())
    })?;
    if let Some(bytes) = cover_bytes {
        sync.queue_cover_write(db, &book.id, bytes);
    }
    if let (Some(path), Some(bytes)) = (cover_path.as_deref(), cover_bytes) {
        book.cover_path = Some(path.to_string());
        book.has_cover = true;
        book.cover_thumb = thumbs::write_logged(db, &book.id, path, bytes);
    }
    Ok(())
}

fn schedule_post_import_jobs(book: &Book, app: &AppHandle, notify_shelf_auto_status: bool) {
    if book.render_format.as_deref() == Some("text") {
        schedule_text_book_preparation(app.clone(), book.id.clone());
    } else if is_conversion_book(book.render_format.as_deref(), book.source_format.as_deref()) {
        // Grounding indexing for these runs when the conversion publishes,
        // reading the converted EPUB rather than the raw source.
        schedule_book_conversion(app.clone(), book.id.clone());
    } else {
        crate::ai::grounding::index::schedule_index(
            app.clone(),
            book.id.clone(),
            crate::background_jobs::Priority::Batch,
        );
        // Difficulty is readable straight from the imported file. Text and
        // conversion books get theirs when their preparation publishes,
        // which is the first moment their text exists.
        crate::commands::book_difficulty::schedule_book_difficulty(app.clone(), book.id.clone());
    }
    if notify_shelf_auto_status {
        // The `BookImported` AI jobs, once the index above is ready.
        crate::commands::shelf_auto_status::on_book_imported(app, &book.id);
    }
}

/// Interactive import outcome for user-initiated imports (file picker,
/// drag-and-drop, OS "Open With"). Headless callers (`do_import_from_path`,
/// MCP, tests) keep the two-arm `Imported` contract.
enum InteractiveImported {
    New(Book),
    OnShelf(Book),
    ReplaceCandidate(ReplaceCandidate),
}

fn import_user_selected_path(
    path: &Path,
    db: &Db,
    sync: &SyncWriter,
    app: &AppHandle,
) -> AppResult<InteractiveImported> {
    let file_path = path
        .to_str()
        .ok_or_else(|| AppError::Other("BOOK_IMPORT_PATH_INVALID".to_string()))?;
    let format = detect_import_format(path)?;
    let source_hash = source_sha256(path)?;
    let _same_file = SameFileImport::claim(&source_hash);
    if let Some(mut book) = book_from_same_file(db, &source_hash)? {
        log::info!(
            "import_book: {file_path} is already on the shelf as {}",
            book.id
        );
        restore_missing_file(path, &source_hash, &book, db, sync);
        prepare_again_now_the_file_is_here(&mut book, db, app)?;
        resolve_book_paths(&mut book, db, Some(app))?;
        return Ok(InteractiveImported::OnShelf(book));
    }

    if let Some(candidate) = try_stage_replace_candidate(path, format, &source_hash, db, Some(app))?
    {
        return Ok(InteractiveImported::ReplaceCandidate(candidate));
    }

    let _mutation = sync.mutation_guard()?;
    log::info!(
        "import_book: start file={file_path} format={}",
        format.source_name()
    );
    let mut book = import_format_with_hash(file_path, format, source_hash, db, sync)?;
    schedule_post_import_jobs(&book, app, true);
    resolve_book_paths(&mut book, db, Some(app))?;
    Ok(InteractiveImported::New(book))
}

/// A newly picked/dropped file whose SHA-256 differs from every file on the
/// shelf, yet whose normalized `(title, author)` and format uniquely match an
/// existing book. Held in a local staging copy under `token` so the webview
/// never touches arbitrary filesystem paths.
#[derive(Debug, Clone, Serialize)]
pub struct ReplaceCandidate {
    pub token: String,
    pub file_name: String,
    pub existing_book: Book,
    pub incoming_title: String,
    pub incoming_author: String,
    pub highlight_count: usize,
    pub note_count: usize,
}

/// Reader's decision in the same-book replacement prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplaceResolution {
    ReplaceExisting,
    ImportAsNew,
    Cancel,
}

/// One file's outcome within a dialog-driven import batch that failed —
/// paired with `imported` on `ImportBatchResult` so the caller can report a
/// partial success ("N imported, M failed") instead of the whole picker
/// selection dying on its first bad file.
#[derive(Debug, Clone, Serialize)]
pub struct ImportFailure {
    pub file_name: String,
    pub error: String,
}

/// Result of a (possibly multi-file) dialog import. All fields empty means the
/// user cancelled the picker — that is not itself an error.
#[derive(Debug, Default, Serialize)]
pub struct ImportBatchResult {
    pub imported: Vec<Book>,
    pub failures: Vec<ImportFailure>,
    /// Books the picked files had already made, left as they are: the shelf
    /// says so and shows where they are.
    pub on_shelf: Vec<Book>,
    /// Files with a different hash that uniquely matched an existing book on
    /// the shelf by normalized title, author, and format; waiting for the
    /// reader to choose between updating the existing book or adding a new one.
    pub replace_candidates: Vec<ReplaceCandidate>,
}

impl ImportBatchResult {
    /// Records one picked file's outcome.
    fn add(&mut self, file_name: String, path: &Path, outcome: AppResult<InteractiveImported>) {
        match outcome {
            Ok(InteractiveImported::New(book)) => self.imported.push(book),
            Ok(InteractiveImported::OnShelf(book)) => self.on_shelf.push(book),
            Ok(InteractiveImported::ReplaceCandidate(candidate)) => {
                self.replace_candidates.push(candidate)
            }
            Err(error) => {
                log::warn!(
                    "import_book_from_dialog: failed for {}: {error}",
                    path.display()
                );
                self.failures.push(ImportFailure {
                    file_name,
                    error: error.to_string(),
                });
            }
        }
    }
}

/// Import through a native file chooser, one or many files at once. The
/// webview never supplies an arbitrary path, which keeps this command within
/// Tauri's file-scope model.
///
/// Each file is imported independently: one bad file (unsupported content,
/// a corrupt archive, …) is recorded in `failures` and the rest of the
/// selection still goes through, rather than the whole batch aborting on the
/// first error — the same "skip and keep going" contract
/// `import_external_paths` already gives drag-and-drop. A file whose book is
/// already on the shelf is not imported again (`do_import_from_path`).
///
/// Emits `book-imported` once per successful batch (not once per file) so
/// every listener — including onboarding's first-run import, which has no
/// other way to learn the library changed underneath it — refreshes exactly
/// once per picker round-trip instead of once per file.
#[tauri::command]
pub async fn import_book_from_dialog(
    app: AppHandle,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<ImportBatchResult> {
    // Android's picker hands out `content://` URIs, not paths; the platform
    // copies them into the cache first (platform/book_intake.rs).
    if crate::platform::book_intake::HAS_NATIVE_PICKER {
        let picker_app = app.clone();
        let received = tauri::async_runtime::spawn_blocking(move || {
            crate::platform::book_intake::native_picker(&picker_app)
        })
        .await
        .map_err(|error| AppError::Other(error.to_string()))??;
        return Ok(import_received_batch(received, &db, &sync, &app));
    }

    let Some(selected) = app
        .dialog()
        .file()
        .add_filter("Books", IMPORTABLE_BOOK_EXTENSIONS)
        .blocking_pick_files()
    else {
        return Ok(ImportBatchResult::default());
    };

    let mut result = ImportBatchResult::default();
    for file in selected {
        let file_name = file
            .as_path()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .unwrap_or("?")
            .to_string();
        let path = match file.into_path() {
            Ok(path) => path,
            Err(_) => {
                result.failures.push(ImportFailure {
                    file_name,
                    error: "BOOK_IMPORT_PATH_INVALID".to_string(),
                });
                continue;
            }
        };
        let outcome = import_user_selected_path(&path, &db, &sync, &app);
        result.add(file_name, &path, outcome);
    }

    if !result.imported.is_empty() {
        let _ = app.emit("book-imported", ());
    }
    Ok(result)
}

/// One picker round-trip on a platform with its own picker: the same
/// per-file contract as the dialog path, with files Lantern cannot open
/// reported as `UNSUPPORTED_FORMAT` (that picker shows every type).
fn import_received_batch(
    received: crate::platform::book_intake::Received,
    db: &Db,
    sync: &SyncWriter,
    app: &AppHandle,
) -> ImportBatchResult {
    let mut result = ImportBatchResult {
        failures: received_failures(&received),
        ..ImportBatchResult::default()
    };
    for file in &received.files {
        let path = file.path();
        if !is_importable_book_path(path) {
            result.failures.push(ImportFailure {
                file_name: display_file_name(path),
                error: "UNSUPPORTED_FORMAT".to_string(),
            });
            continue;
        }
        let outcome = import_user_selected_path(path, db, sync, app);
        result.add(display_file_name(path), path, outcome);
    }
    // `received` drops here, deleting the cache copies.
    drop(received);
    if !result.imported.is_empty() {
        let _ = app.emit("book-imported", ());
    }
    result
}

/// One book downloaded from a drive (`library_drive`): the picker's contract.
/// The caller deletes the file. Blocks; not for the main thread.
pub(crate) fn import_downloaded_book(path: &Path, app: &AppHandle) -> ImportBatchResult {
    let mut result = ImportBatchResult::default();
    let outcome = import_user_selected_path(path, &app.state(), &app.state(), app);
    result.add(display_file_name(path), path, outcome);
    if !result.imported.is_empty() {
        let _ = app.emit("book-imported", ());
    }
    result
}

fn received_failures(received: &crate::platform::book_intake::Received) -> Vec<ImportFailure> {
    received
        .failures
        .iter()
        .map(|(name, error)| ImportFailure {
            file_name: name.clone(),
            error: error.clone(),
        })
        .collect()
}

/// Books another app opened in or shared to Lantern (Android): one delivery
/// is one request to open, like a double-click on the desktop
/// (`open_external_paths`). The cache copies are deleted when it is done.
pub(crate) fn import_received_files(
    received: crate::platform::book_intake::Received,
    app: AppHandle,
) {
    tauri::async_runtime::spawn_blocking(move || {
        let (Some(db), Some(sync)) = (app.try_state::<Db>(), app.try_state::<SyncWriter>()) else {
            log::warn!(
                "import: ignoring {} opened file(s), the library is not open",
                received.files.len()
            );
            return;
        };
        let failures = received_failures(&received);
        let paths = received
            .files
            .iter()
            .map(|f| f.path().to_path_buf())
            .collect();
        open_paths(paths, failures, &db, &sync, &app);
        drop(received);
    });
}

/// Native drag/drop events have already been approved by the operating
/// system. They are handled in Rust instead of forwarding a path through a
/// webview command.
///
/// The event arrives on the main thread, and an import parses, hashes and
/// copies the whole file, so the work runs on the blocking pool: a large PDF
/// dropped on the window must not freeze the UI. Results still arrive as the
/// `book-import-started` / `book-imported` / `book-import-finished` events;
/// books that were already on the shelf come back in the last, for the shelf
/// to point at.
pub(crate) fn import_external_paths(paths: Vec<PathBuf>, app: AppHandle) {
    tauri::async_runtime::spawn_blocking(move || {
        // Absent on the startup failure page, where there is no library to
        // import into.
        let (Some(db), Some(sync)) = (app.try_state::<Db>(), app.try_state::<SyncWriter>()) else {
            log::warn!(
                "import: ignoring {} dropped file(s), the library is not open",
                paths.len()
            );
            return;
        };
        let batch = import_paths(paths, Vec::new(), &db, &sync, &app);
        announce_finished(
            &app,
            &batch.failures,
            &batch.on_shelf,
            &batch.replace_candidates,
        );
    });
}

/// The book the OS last asked Lantern to open, until the library window takes
/// it (`take_open_request`). Kept, not only announced: the book that launched
/// the app is imported before the page is listening, so the page is told again
/// once it is up (`announce_open_request`).
#[derive(Default)]
pub struct OpenRequest(std::sync::Mutex<Option<String>>);

impl OpenRequest {
    fn slot(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// The id of the book waiting to be opened, if any; taking it clears it.
#[tauri::command]
pub fn take_open_request(request: State<'_, OpenRequest>) -> Option<String> {
    request.slot().take()
}

/// Tells the library window again that a book is waiting, once its page is up
/// (`app_ready`). The page asks for nothing at startup, so a launch without a
/// book costs it no call; and its listener is registered by an async call of
/// its own that can land just after `app_ready`, so this repeats for a moment
/// until the book is taken.
pub(crate) fn announce_open_request(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for wait_ms in [0, 500, 2000] {
            tokio::time::sleep(std::time::Duration::from_millis(wait_ms)).await;
            let waiting = app
                .try_state::<OpenRequest>()
                .is_some_and(|request| request.slot().is_some());
            if !waiting {
                return;
            }
            let _ = app.emit("book-open-requested", ());
        }
    });
}

/// Books the OS asked Lantern to open: a double-click or 打开方式 on Windows,
/// handed over by `platform::open_files` as one list per launch, in the order
/// the launches came, and 打开方式 or a drop on the Dock icon on macOS
/// (`RunEvent::Opened`). Imported like a drop, with the same events and toast;
/// when a launch brought one book, the library window then opens it
/// (`src/components/OpenRequests.tsx`), since the reader asked to read it, not
/// only to add it, and a book already on the shelf opens where it was left.
/// Explorer starts one launch per file when several are opened at once, so
/// all are imported and the last stays open.
pub(crate) fn open_external_paths(launches: Vec<Vec<PathBuf>>, app: AppHandle) {
    tauri::async_runtime::spawn_blocking(move || {
        let (Some(db), Some(sync)) = (app.try_state::<Db>(), app.try_state::<SyncWriter>()) else {
            log::warn!(
                "import: ignoring {} opened file(s), the library is not open",
                launches.iter().map(Vec::len).sum::<usize>()
            );
            return;
        };
        for paths in launches {
            open_paths(paths, Vec::new(), &db, &sync, &app);
        }
    });
}

/// One request from the OS to open `paths`: imports what is new, and when it
/// comes to one book, new or already on the shelf, asks the library window to
/// open it.
fn open_paths(
    paths: Vec<PathBuf>,
    failures: Vec<ImportFailure>,
    db: &Db,
    sync: &SyncWriter,
    app: &AppHandle,
) {
    let batch = import_paths(paths, failures, db, sync, app);
    let book = match (
        batch.imported.as_slice(),
        batch.on_shelf.as_slice(),
        batch.replace_candidates.is_empty(),
    ) {
        ([book], [], true) | ([], [book], true) => Some(book.id.clone()),
        _ => None,
    };
    // The book that opens needs no word that it was on the shelf already.
    let on_shelf: &[Book] = if book.is_some() { &[] } else { &batch.on_shelf };
    announce_finished(app, &batch.failures, on_shelf, &batch.replace_candidates);
    if let (Some(id), Some(request)) = (book, app.try_state::<OpenRequest>()) {
        log::info!("open with: opening book {id}");
        *request.slot() = Some(id);
        let _ = app.emit("book-open-requested", ());
    }
}

/// What one batch of dropped or opened files came to.
struct ImportedPaths {
    imported: Vec<Book>,
    on_shelf: Vec<Book>,
    replace_candidates: Vec<ReplaceCandidate>,
    failures: Vec<ImportFailure>,
}

/// `book-import-finished`'s payload.
#[derive(Clone, Serialize)]
struct ImportFinished<'a> {
    failures: &'a [ImportFailure],
    on_shelf: &'a [Book],
    replace_candidates: &'a [ReplaceCandidate],
}

/// Ends the batch `import_paths` announced: `book-import-finished` with every
/// failure — files of a kind Lantern cannot open included — and the books
/// that were on the shelf already, for the shelf to say so and point at them.
fn announce_finished(
    app: &AppHandle,
    failures: &[ImportFailure],
    on_shelf: &[Book],
    replace_candidates: &[ReplaceCandidate],
) {
    let _ = app.emit(
        "book-import-finished",
        ImportFinished {
            failures,
            on_shelf,
            replace_candidates,
        },
    );
}

/// Announces the batch so the shelf can show the same "importing" toast as
/// the Import button: `book-import-started` before the first file and
/// `book-imported` with each new book. The caller ends it
/// (`announce_finished`).
fn import_paths(
    paths: Vec<PathBuf>,
    mut failures: Vec<ImportFailure>,
    db: &Db,
    sync: &SyncWriter,
    app: &AppHandle,
) -> ImportedPaths {
    let mut importable = Vec::new();
    for path in paths {
        if path.is_file() && is_importable_book_path(&path) {
            importable.push(path);
        } else {
            failures.push(ImportFailure {
                file_name: display_file_name(&path),
                error: "UNSUPPORTED_FORMAT".to_string(),
            });
        }
    }
    let _ = app.emit("book-import-started", importable.len());
    let mut imported = Vec::new();
    let mut on_shelf = Vec::new();
    let mut replace_candidates = Vec::new();
    for path in importable {
        match import_user_selected_path(path.as_path(), db, sync, app) {
            Ok(InteractiveImported::New(book)) => {
                let _ = app.emit("book-imported", &book);
                imported.push(book);
            }
            Ok(InteractiveImported::OnShelf(book)) => on_shelf.push(book),
            Ok(InteractiveImported::ReplaceCandidate(candidate)) => {
                replace_candidates.push(candidate)
            }
            Err(error) => {
                log::warn!(
                    "import_book: native import failed for {}: {error}",
                    path.display()
                );
                failures.push(ImportFailure {
                    file_name: display_file_name(&path),
                    error: error.to_string(),
                });
            }
        }
    }
    ImportedPaths {
        imported,
        on_shelf,
        replace_candidates,
        failures,
    }
}

fn display_file_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("?")
        .to_string()
}

pub(crate) fn is_importable_book_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            IMPORTABLE_BOOK_EXTENSIONS
                .iter()
                .any(|allowed| extension.eq_ignore_ascii_case(allowed))
        })
}

/// What importing a file came to.
#[derive(Debug)]
pub(crate) enum Imported {
    /// A new book on the shelf.
    New(Book),
    /// The book already on the shelf that was made from this same file. Not
    /// imported again: a second copy would start from the first page, with
    /// none of the first one's notes.
    OnShelf(Book),
}

/// Imports the file at `file_path`, unless a book made from the same file is
/// already on the shelf: the one rule every way in shares (the Import button,
/// a drop on the window, a book opened from the file manager or shared from
/// another app, an MCP client). The same file is the same bytes
/// (`source_sha256`), wherever it lies and whatever it is called; one byte
/// changed is another book. A deleted book is not on the shelf (its row is
/// gone, only a tombstone is left), so its file comes in as a new book.
pub(crate) fn do_import_from_path(
    file_path: &str,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Imported> {
    let format = detect_import_format(Path::new(&file_path))?;
    let source_sha256 = source_sha256(Path::new(file_path))?;
    // Held from the look at the shelf to the insert: the same file imported
    // twice at once (a double-click repeated while the first copy is still
    // being made) finds the first one's book instead of adding a second.
    let _same_file = SameFileImport::claim(&source_sha256);
    if let Some(book) = book_from_same_file(db, &source_sha256)? {
        log::info!(
            "import_book: {file_path} is already on the shelf as {}",
            book.id
        );
        restore_missing_file(Path::new(file_path), &source_sha256, &book, db, sync);
        return Ok(Imported::OnShelf(book));
    }
    let _mutation = sync.mutation_guard()?;
    log::info!(
        "import_book: start file={file_path} format={}",
        format.source_name()
    );
    let book = import_format_with_hash(file_path, format, source_sha256, db, sync)?;
    Ok(Imported::New(book))
}

fn import_format_with_hash(
    file_path: &str,
    format: ImportFormat,
    source_sha256: String,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    match format {
        ImportFormat::Pdf => import_pdf(file_path, source_sha256, db, sync),
        ImportFormat::Epub => import_epub(file_path, source_sha256, db, sync),
        ImportFormat::Txt => import_text(file_path, source_sha256, "txt", db, sync),
        ImportFormat::Markdown => import_text(file_path, source_sha256, "markdown", db, sync),
        ImportFormat::Html => import_text(file_path, source_sha256, "html", db, sync),
        ImportFormat::Mobi | ImportFormat::Fb2 | ImportFormat::Fbz | ImportFormat::Cbz => {
            import_native(file_path, source_sha256, format, db, sync)
        }
    }
}

/// Puts back the file of a book on the shelf that this device does not have
/// (it never came down from the cloud drive, or was lost), from the same file
/// opened or imported again. The book's file is a copy of the file it was
/// imported from, so the bytes are checked against the book's while they are
/// copied, and land under the book's own name only when they match. An iCloud
/// placeholder is left to iCloud, which brings the file down when the book
/// opens. When it cannot be done, the book is left as it was: it opens, or
/// says its file is missing, as before.
fn restore_missing_file(from: &Path, source_sha256: &str, book: &Book, db: &Db, sync: &SyncWriter) {
    let restore = || -> AppResult<bool> {
        let to = db.resolve_path(source_copy(book))?;
        if icloud::file_availability(&to) != icloud::FileAvailability::Missing {
            return Ok(false);
        }
        let _mutation = sync.mutation_guard()?;
        copy_if_same(from, &to, source_sha256)
    };
    match restore() {
        Ok(true) => log::info!(
            "import_book: put back the missing file of {} from {}",
            book.id,
            from.display()
        ),
        Ok(false) => {}
        Err(error) => log::warn!(
            "import_book: could not put back the missing file of {}: {error}",
            book.id
        ),
    }
}

/// The book's own copy of the file it was imported from, the file its
/// `source_sha256` is the hash of (stored as `file_path` too, except by the
/// oldest books, which have no `source_file_path`).
pub(super) fn source_copy(book: &Book) -> &str {
    book.source_file_path.as_deref().unwrap_or(&book.file_path)
}

/// Copies `from` to `to` through a temporary file beside it, hashing the bytes
/// on the way: `to` appears, whole, only when they hash to `sha256`. A
/// temporary file's name starts with a dot, which the cloud drive's transfer
/// leaves alone (`sync::remote::paths::classify`). Returns whether it copied.
pub(super) fn copy_if_same(from: &Path, to: &Path, sha256: &str) -> AppResult<bool> {
    let parent = to
        .parent()
        .ok_or_else(|| AppError::Other("BOOK_FILE_PATH_INVALID".to_string()))?;
    fs::create_dir_all(parent)?;
    let mut source = fs::File::open(from)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 64 * 1024];
    loop {
        let read = source.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        temporary.write_all(&buffer[..read])?;
    }
    if format!("{:x}", hasher.finalize()) != sha256 {
        return Ok(false);
    }
    temporary.as_file().sync_all()?;
    temporary.persist(to).map_err(|error| error.error)?;
    Ok(true)
}

/// A book on the shelf whose preparation (a TXT made readable, a MOBI
/// converted) stopped because this device did not have its file, now that the
/// file is here: it is prepared again, as its retry button would.
fn prepare_again_now_the_file_is_here(book: &mut Book, db: &Db, app: &AppHandle) -> AppResult<()> {
    if !preparation_stopped_for_a_missing_file(book) {
        return Ok(());
    }
    let here = db
        .resolve_path(source_copy(book))
        .is_ok_and(|path| icloud::file_availability(&path) == icloud::FileAvailability::Available);
    if !here {
        return Ok(());
    }
    let again = if book.render_format.as_deref() == Some("text") {
        super::text_prepare::prepare_again(db, app, &book.id)?
    } else {
        super::convert_prepare::convert_again(db, app, &book.id)?
    };
    if again {
        book.preparation_state = "pending".to_string();
        book.preparation_error = None;
    }
    Ok(())
}

/// Whether the book's preparation failed only for want of its file here.
pub(super) fn preparation_stopped_for_a_missing_file(book: &Book) -> bool {
    let preparing = book.render_format.as_deref() == Some("text")
        || is_conversion_book(book.render_format.as_deref(), book.source_format.as_deref());
    preparing
        && book.preparation_state == "failed"
        && matches!(
            book.preparation_error.as_deref(),
            Some("SOURCE_UNAVAILABLE" | "TEXT_SOURCE_UNAVAILABLE")
        )
}

/// The book on the shelf made from the file with this hash, the first one
/// when two devices brought the same file in before they synced.
fn book_from_same_file(db: &Db, source_sha256: &str) -> AppResult<Option<Book>> {
    use rusqlite::OptionalExtension;
    let id: Option<String> = db
        .reader()
        .query_row(
            "SELECT id FROM books WHERE source_sha256 = ?1 ORDER BY created_at, id LIMIT 1",
            params![source_sha256],
            |row| row.get(0),
        )
        .optional()?;
    id.map(|id| super::query::query_book(db, &id)).transpose()
}

/// The files being imported right now, by hash.
static IMPORTING: std::sync::Mutex<std::collections::BTreeSet<String>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());
static IMPORT_DONE: std::sync::Condvar = std::sync::Condvar::new();

/// This thread's claim on importing one file: a second import of the same
/// file waits until the first has put its book on the shelf (or failed).
/// Imports of different files never wait for each other.
pub(crate) struct SameFileImport(String);

impl SameFileImport {
    pub(crate) fn claim(source_sha256: &str) -> Self {
        let mut importing = IMPORTING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while importing.contains(source_sha256) {
            importing = IMPORT_DONE
                .wait(importing)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        importing.insert(source_sha256.to_string());
        Self(source_sha256.to_string())
    }
}

impl Drop for SameFileImport {
    fn drop(&mut self) {
        IMPORTING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.0);
        IMPORT_DONE.notify_all();
    }
}

// ---------------------------------------------------------------------------
// Same-book replacement detection, staging, and lossless file update
// ---------------------------------------------------------------------------

const PENDING_REPLACEMENT_TTL: Duration = Duration::from_secs(30 * 60);

struct PendingReplacement {
    staged_dir: PathBuf,
    staged_path: PathBuf,
    format: ImportFormat,
    source_sha256: String,
    existing_book_id: String,
    created_at: Instant,
}

impl Drop for PendingReplacement {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.staged_dir);
    }
}

static PENDING_REPLACEMENTS: LazyLock<Mutex<HashMap<String, PendingReplacement>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn prune_expired_pending(store: &mut HashMap<String, PendingReplacement>) {
    let now = Instant::now();
    store.retain(|_, item| now.saturating_duration_since(item.created_at) < PENDING_REPLACEMENT_TTL);
}

fn fold_fullwidth(input: &str) -> String {
    input
        .chars()
        .map(|c| match c {
            '\u{3000}' => ' ',
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
            '【' => '[',
            '】' => ']',
            '—' | '–' => '-',
            _ => c,
        })
        .collect()
}

fn collapse_and_tighten_brackets(input: &str) -> String {
    let mut collapsed = String::with_capacity(input.len());
    let mut pending_space = false;
    for ch in input.chars() {
        if ch.is_whitespace() {
            pending_space = !collapsed.is_empty();
            continue;
        }
        if matches!(ch, '(' | ')' | '[' | ']' | ':') {
            pending_space = false;
            collapsed.push(ch);
            continue;
        }
        if pending_space && !collapsed.ends_with(['(', '[', ':']) {
            collapsed.push(' ');
        }
        pending_space = false;
        collapsed.push(ch);
    }
    collapsed
}

/// Normalize a book title for same-book detection: folds full/half-width ASCII
/// and brackets, strips book-title wrappers (`《》`, `「」`, quotes), collapses
/// whitespace, and lowercases. Returns `None` for empty or generic placeholder
/// titles (`"Untitled"`, `"未命名"`, etc.).
pub(crate) fn normalize_book_title(raw: &str) -> Option<String> {
    let folded = fold_fullwidth(raw);
    let cleaned: String = folded
        .chars()
        .map(|ch| match ch {
            '《' | '》' | '〈' | '〉' | '「' | '」' | '『' | '』' => ' ',
            _ => ch,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches(|ch: char| {
        matches!(ch, '"' | '\'' | '“' | '”' | '‘' | '’')
    });
    let normalized = collapse_and_tighten_brackets(trimmed).to_lowercase();
    if normalized.is_empty() {
        return None;
    }
    if matches!(
        normalized.as_str(),
        "untitled"
            | "unknown"
            | "unknown title"
            | "new document"
            | "document"
            | "book"
            | "未命名"
            | "无标题"
            | "新建文本文档"
    ) {
        return None;
    }
    Some(normalized)
}

/// Normalize an author name; returns `None` for blank or generic placeholder
/// values like `"Unknown Author"` or `"佚名"`.
pub(crate) fn normalize_book_author(raw: &str) -> Option<String> {
    let folded = fold_fullwidth(raw);
    let trimmed = folded.trim().trim_matches(|ch: char| {
        matches!(ch, '"' | '\'' | '“' | '”' | '‘' | '’')
    });
    let normalized = collapse_and_tighten_brackets(trimmed).to_lowercase();
    if normalized.is_empty() {
        return None;
    }
    if matches!(
        normalized.as_str(),
        "unknown"
            | "unknown author"
            | "anonymous"
            | "n/a"
            | "none"
            | "佚名"
            | "未知"
            | "未知作者"
            | "不详"
    ) {
        return None;
    }
    Some(normalized)
}

fn author_tokens(normalized: &str) -> Vec<&str> {
    let mut tokens: Vec<&str> = normalized
        .split(|ch: char| ch.is_whitespace() || matches!(ch, ',' | '.' | ';'))
        .filter(|part| !part.is_empty())
        .collect();
    tokens.sort_unstable();
    tokens
}

pub(crate) fn authors_match(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let tokens_a = author_tokens(a);
    let tokens_b = author_tokens(b);
    tokens_a.len() >= 2 && tokens_a == tokens_b
}

fn source_format_for_import(path: &Path, format: ImportFormat) -> AppResult<(String, String)> {
    match format {
        ImportFormat::Pdf => Ok(("pdf".to_string(), "pdf".to_string())),
        ImportFormat::Epub => Ok(("epub".to_string(), "epub".to_string())),
        ImportFormat::Txt => Ok((
            "txt".to_string(),
            path.extension()
                .and_then(|v| v.to_str())
                .unwrap_or("txt")
                .to_ascii_lowercase(),
        )),
        ImportFormat::Markdown => Ok((
            "markdown".to_string(),
            path.extension()
                .and_then(|v| v.to_str())
                .unwrap_or("md")
                .to_ascii_lowercase(),
        )),
        ImportFormat::Html => Ok((
            "html".to_string(),
            path.extension()
                .and_then(|v| v.to_str())
                .unwrap_or("html")
                .to_ascii_lowercase(),
        )),
        ImportFormat::Mobi | ImportFormat::Fb2 | ImportFormat::Fbz | ImportFormat::Cbz => {
            let ext = format
                .native_extension(path)
                .ok_or_else(unsupported_format)?;
            let source_format = if format == ImportFormat::Mobi {
                ext.clone()
            } else {
                format.source_name().to_string()
            };
            Ok((source_format, ext))
        }
    }
}

fn has_books_with_source_format(db: &Db, source_format: &str) -> AppResult<bool> {
    let exists: bool = db.reader().query_row(
        "SELECT EXISTS(SELECT 1 FROM books WHERE LOWER(COALESCE(source_format, format)) = LOWER(?1))",
        params![source_format],
        |row| row.get(0),
    )?;
    Ok(exists)
}

fn inspect_incoming_title_author(path: &Path, format: ImportFormat) -> AppResult<(String, String)> {
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("Untitled")
        .trim();
    let fallback_title = if stem.is_empty() { "Untitled" } else { stem };
    match format {
        ImportFormat::Epub => {
            let metadata = epub::extract_metadata(path)?;
            Ok((metadata.title, metadata.author))
        }
        ImportFormat::Pdf => {
            let extracted = extract_pdf(path, fallback_title);
            Ok((extracted.title, extracted.author))
        }
        ImportFormat::Txt | ImportFormat::Markdown | ImportFormat::Html => {
            Ok((fallback_title.to_string(), "Unknown Author".to_string()))
        }
        ImportFormat::Mobi => {
            let embedded = super::mobi_meta::extract_metadata(path).unwrap_or_default();
            Ok((
                embedded
                    .title
                    .unwrap_or_else(|| fallback_title.to_string()),
                embedded
                    .author
                    .unwrap_or_else(|| "Unknown Author".to_string()),
            ))
        }
        ImportFormat::Fb2 | ImportFormat::Fbz | ImportFormat::Cbz => {
            Ok((fallback_title.to_string(), "Unknown Author".to_string()))
        }
    }
}

/// Find the unique non-deleted book on the shelf matching `(title, author)` and
/// `source_format`. Returns `Ok(None)` when there is no match, when the title
/// is blank/generic, or when more than one existing book matches (ambiguous).
pub(crate) fn find_replace_candidate(
    db: &Db,
    incoming_title: &str,
    incoming_author: &str,
    source_format: &str,
) -> AppResult<Option<Book>> {
    let Some(norm_title) = normalize_book_title(incoming_title) else {
        return Ok(None);
    };
    let norm_author = normalize_book_author(incoming_author);
    if norm_title.is_ascii() && norm_title.len() < 2 && norm_author.is_none() {
        return Ok(None);
    }

    let matched_ids: Vec<String> = {
        let conn = db.reader();
        let mut stmt = conn.prepare(
            "SELECT id, title, author, COALESCE(original_title, '') FROM books
             WHERE LOWER(COALESCE(source_format, format)) = LOWER(?1)",
        )?;
        let rows = stmt.query_map(params![source_format], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;
        let mut ids = Vec::new();
        for row in rows {
            // A file still carries the title the book had before it was cleaned
            // (`commands::book_title`).
            let (id, existing_title, existing_author, original_title) = row?;
            if ![&existing_title, &original_title]
                .iter()
                .any(|title| normalize_book_title(title).as_deref() == Some(norm_title.as_str()))
            {
                continue;
            }
            let existing_norm_author = normalize_book_author(&existing_author);
            let author_ok = match (norm_author.as_deref(), existing_norm_author.as_deref()) {
                (Some(a), Some(b)) => authors_match(a, b),
                _ => true,
            };
            if author_ok {
                ids.push(id);
                if ids.len() > 1 {
                    return Ok(None);
                }
            }
        }
        ids
    };

    if matched_ids.len() == 1 {
        Ok(Some(super::query::query_book(db, &matched_ids[0])?))
    } else {
        Ok(None)
    }
}

fn query_book_annotation_counts(db: &Db, book_id: &str) -> AppResult<(usize, usize)> {
    let conn = db.reader();
    let highlights: i64 = conn.query_row(
        "SELECT COUNT(*) FROM highlights WHERE book_id = ?1",
        params![book_id],
        |row| row.get(0),
    )?;
    let notes: i64 = conn.query_row(
        "SELECT COUNT(*) FROM notes WHERE book_id = ?1 AND scope = 'book'",
        params![book_id],
        |row| row.get(0),
    )?;
    Ok((highlights.max(0) as usize, notes.max(0) as usize))
}

fn safe_staged_filename(path: &Path, fallback_ext: &str) -> String {
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .map(str::trim)
        .filter(|name| {
            !name.is_empty()
                && *name != "."
                && *name != ".."
                && !name.contains('/')
                && !name.contains('\\')
                && !name.contains('\0')
        });
    match name {
        Some(valid) => valid.to_string(),
        None => format!("book.{fallback_ext}"),
    }
}

fn try_stage_replace_candidate(
    path: &Path,
    format: ImportFormat,
    source_hash: &str,
    db: &Db,
    app: Option<&AppHandle>,
) -> AppResult<Option<ReplaceCandidate>> {
    let (source_format, ext) = source_format_for_import(path, format)?;
    if !has_books_with_source_format(db, &source_format)? {
        return Ok(None);
    }
    let (incoming_title, incoming_author) = inspect_incoming_title_author(path, format)?;
    let Some(mut existing_book) =
        find_replace_candidate(db, &incoming_title, &incoming_author, &source_format)?
    else {
        return Ok(None);
    };

    let (highlight_count, note_count) = query_book_annotation_counts(db, &existing_book.id)?;
    resolve_book_paths(&mut existing_book, db, app)?;

    let token = uuid::Uuid::new_v4().to_string();
    let local_dir = db.local_data_dir()?;
    let staged_dir = local_dir.join("pending_imports").join(&token);
    fs::create_dir_all(&staged_dir)?;
    let safe_name = safe_staged_filename(path, &ext);
    let staged_path = staged_dir.join(&safe_name);
    if let Err(error) = fs::copy(path, &staged_path) {
        let _ = fs::remove_dir_all(&staged_dir);
        return Err(error.into());
    }

    let file_name = display_file_name(path);
    let pending = PendingReplacement {
        staged_dir,
        staged_path,
        format,
        source_sha256: source_hash.to_string(),
        existing_book_id: existing_book.id.clone(),
        created_at: Instant::now(),
    };

    {
        let mut store = PENDING_REPLACEMENTS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        prune_expired_pending(&mut store);
        // Replace any stale pending entry for the exact same (book, file hash).
        store.retain(|_, item| {
            !(item.existing_book_id == pending.existing_book_id
                && item.source_sha256 == pending.source_sha256)
        });
        store.insert(token.clone(), pending);
    }

    Ok(Some(ReplaceCandidate {
        token,
        file_name,
        existing_book,
        incoming_title,
        incoming_author,
        highlight_count,
        note_count,
    }))
}

fn parse_text_loc(value: &str) -> Option<(usize, usize)> {
    let rest = value.strip_prefix("textloc:v2:")?;
    let (start, end) = rest.split_once(':')?;
    let start: usize = start.parse().ok()?;
    let end: usize = end.parse().ok()?;
    (end >= start).then_some((start, end))
}

fn utf16_offset_at_byte(text: &str, byte_idx: usize) -> usize {
    text[..byte_idx].encode_utf16().count()
}

fn slice_by_utf16(text: &str, start_u16: usize, end_u16: usize) -> Option<String> {
    if end_u16 < start_u16 {
        return None;
    }
    let mut current = 0usize;
    let mut byte_start = None;
    let mut byte_end = None;
    for (byte_idx, ch) in text.char_indices() {
        if current == start_u16 && byte_start.is_none() {
            byte_start = Some(byte_idx);
        }
        if current == end_u16 {
            byte_end = Some(byte_idx);
            break;
        }
        current += ch.len_utf16();
    }
    if current == start_u16 && byte_start.is_none() {
        byte_start = Some(text.len());
    }
    if current == end_u16 && byte_end.is_none() {
        byte_end = Some(text.len());
    }
    let (bs, be) = (byte_start?, byte_end?);
    Some(text[bs..be].to_string())
}

fn collapse_whitespace(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Re-anchor a `textloc:v2:<start>:<end>` highlight in a revised text book
/// using exact substring search first, then whitespace-collapsed matching,
/// choosing the occurrence closest to `old_start`. Returns `None` when the old
/// anchor already matches or when the quote is absent (never deletes notes).
fn reanchor_text_location(normalized_text: &str, old_cfi: &str, quote: &str) -> Option<String> {
    let (old_start, old_end) = parse_text_loc(old_cfi)?;
    let trimmed_quote = quote.trim();
    if trimmed_quote.is_empty() {
        return None;
    }
    let collapsed_quote = collapse_whitespace(trimmed_quote);
    if let Some(existing_slice) = slice_by_utf16(normalized_text, old_start, old_end) {
        if existing_slice == quote || collapse_whitespace(&existing_slice) == collapsed_quote {
            return None;
        }
    }

    // 1. Exact substring search, choosing the occurrence closest to old_start.
    let mut best: Option<(usize, usize, usize)> = None;
    let mut search_from = 0usize;
    while let Some(rel) = normalized_text[search_from..].find(trimmed_quote) {
        let byte_start = search_from + rel;
        let u16_start = utf16_offset_at_byte(normalized_text, byte_start);
        let u16_end = u16_start + trimmed_quote.encode_utf16().count();
        let distance = u16_start.abs_diff(old_start);
        if best.is_none_or(|(best_dist, _, _)| distance < best_dist) {
            best = Some((distance, u16_start, u16_end));
        }
        let step = normalized_text[byte_start..]
            .chars()
            .next()
            .map_or(1, char::len_utf8);
        search_from = byte_start + step;
    }
    if let Some((_, new_start, new_end)) = best {
        if new_start != old_start || new_end != old_end {
            return Some(format!("textloc:v2:{new_start}:{new_end}"));
        }
        return None;
    }

    // 2. Whitespace-collapsed search (handles line-wrap / reflow edits).
    let mut flat = String::with_capacity(normalized_text.len());
    let mut flat_u16_starts: Vec<usize> = Vec::new();
    let mut flat_u16_ends: Vec<usize> = Vec::new();
    let mut u16_cursor = 0usize;
    for ch in normalized_text.chars() {
        let ch_u16 = ch.len_utf16();
        if ch.is_whitespace() {
            if !flat.ends_with(' ') {
                flat.push(' ');
                flat_u16_starts.push(u16_cursor);
                flat_u16_ends.push(u16_cursor + ch_u16);
            } else if let Some(last) = flat_u16_ends.last_mut() {
                *last = u16_cursor + ch_u16;
            }
        } else {
            flat.push(ch);
            for _ in 0..ch.len_utf8() {
                flat_u16_starts.push(u16_cursor);
                flat_u16_ends.push(u16_cursor + ch_u16);
            }
        }
        u16_cursor += ch_u16;
    }
    let mut flat_best: Option<(usize, usize, usize)> = None;
    let mut flat_from = 0usize;
    while let Some(rel) = flat[flat_from..].find(&collapsed_quote) {
        let byte_start = flat_from + rel;
        let byte_end = byte_start + collapsed_quote.len();
        if let (Some(&u16_start), Some(&u16_end)) = (
            flat_u16_starts.get(byte_start),
            flat_u16_ends.get(byte_end.saturating_sub(1)),
        ) {
            let distance = u16_start.abs_diff(old_start);
            if flat_best.is_none_or(|(best_dist, _, _)| distance < best_dist) {
                flat_best = Some((distance, u16_start, u16_end));
            }
        }
        let step = flat[byte_start..]
            .chars()
            .next()
            .map_or(1, char::len_utf8);
        flat_from = byte_start + step;
    }
    if let Some((_, new_start, new_end)) = flat_best {
        if new_start != old_start || new_end != old_end {
            return Some(format!("textloc:v2:{new_start}:{new_end}"));
        }
    }
    None
}

struct HighlightReanchor {
    old_id: String,
    old_cfi: String,
    new_cfi: String,
    color: String,
    text_content: String,
}

struct NoteReanchor {
    id: String,
    anchor_kind: String,
    normalized_word: Option<String>,
    scope: String,
    new_location: String,
    selected_text: Option<String>,
    content: String,
    content_format: String,
    created_at: i64,
}

struct TextReanchorPlan {
    highlights: Vec<HighlightReanchor>,
    notes: Vec<NoteReanchor>,
    clamped_current_cfi: Option<String>,
}

fn plan_text_reanchoring(
    db: &Db,
    existing: &Book,
    staged_path: &Path,
    source_format: &str,
) -> TextReanchorPlan {
    let empty = TextReanchorPlan {
        highlights: Vec::new(),
        notes: Vec::new(),
        clamped_current_cfi: None,
    };
    let Ok(bytes) = fs::read(staged_path) else {
        return empty;
    };
    let Ok(decoded) = decode_txt(&bytes) else {
        return empty;
    };
    let text = match source_format {
        "markdown" => markdown_to_text(&decoded),
        "html" => html_to_text(&decoded),
        _ => decoded,
    };
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let total_u16 = normalized.encode_utf16().count();

    let mut highlight_moves = Vec::new();
    let mut location_map: HashMap<String, String> = HashMap::new();
    let mut note_moves = Vec::new();

    {
        let conn = db.reader();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, cfi_range, color, text_content FROM highlights WHERE book_id = ?1",
        ) {
            if let Ok(rows) = stmt.query_map(params![existing.id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            }) {
                for row in rows.flatten() {
                    let (id, cfi_range, color, text_content) = row;
                    let Some(text_content) = text_content else {
                        continue;
                    };
                    if let Some(new_cfi) =
                        reanchor_text_location(&normalized, &cfi_range, &text_content)
                    {
                        location_map.insert(cfi_range.clone(), new_cfi.clone());
                        highlight_moves.push(HighlightReanchor {
                            old_id: id,
                            old_cfi: cfi_range,
                            new_cfi,
                            color,
                            text_content,
                        });
                    }
                }
            }
        };

        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, anchor_kind, normalized_word, scope, location, selected_text, content, content_format, created_at
             FROM notes WHERE book_id = ?1 AND scope = 'book' AND location IS NOT NULL",
        ) {
            if let Ok(rows) = stmt.query_map(params![existing.id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, i64>(8)?,
                ))
            }) {
                for row in rows.flatten() {
                    let (
                        id,
                        anchor_kind,
                        normalized_word,
                        scope,
                        location,
                        selected_text,
                        content,
                        content_format,
                        created_at,
                    ) = row;
                    let moved = location_map.get(&location).cloned().or_else(|| {
                        selected_text
                            .as_deref()
                            .and_then(|quote| reanchor_text_location(&normalized, &location, quote))
                    });
                    if let Some(new_location) = moved {
                        note_moves.push(NoteReanchor {
                            id,
                            anchor_kind,
                            normalized_word,
                            scope,
                            new_location,
                            selected_text,
                            content,
                            content_format,
                            created_at,
                        });
                    }
                }
            }
        };
    }

    let clamped_current_cfi = existing
        .current_cfi
        .as_deref()
        .and_then(parse_text_loc)
        .and_then(|(start, _)| {
            if start >= total_u16 && total_u16 > 0 {
                let ratio = f64::from(existing.progress.clamp(0, 100)) / 100.0;
                let target = ((total_u16 as f64) * ratio)
                    .round()
                    .clamp(0.0, total_u16.saturating_sub(1) as f64)
                    as usize;
                Some(format!("textloc:v2:{target}:{target}"))
            } else {
                None
            }
        });

    TextReanchorPlan {
        highlights: highlight_moves,
        notes: note_moves,
        clamped_current_cfi,
    }
}

fn cleanup_book_derived_caches(local_dir: &Path, book_id: &str) {
    let prepared_path = prepared_document_path(local_dir, book_id);
    let _ = fs::remove_file(&prepared_path);
    if let Ok(backup_path) = prepared_document_backup_path(&prepared_path) {
        let _ = fs::remove_file(backup_path);
    }
    if let Ok(temporary_path) = prepared_document_temporary_path(&prepared_path) {
        let _ = fs::remove_file(temporary_path);
    }
    let _ = fs::remove_file(legacy_prepared_document_path(local_dir, book_id));
    convert_prepare::remove_conversion(&converted_document_path(local_dir, book_id));
}

/// Replace `existing_book_id`'s stored source file with the revised file at
/// `staged_path` while preserving the book's ID, reading progress, reading
/// sessions, highlights, notes, vocabulary links, and AI discussions.
pub(crate) fn do_replace_existing_book(
    existing_book_id: &str,
    staged_path: &Path,
    format: ImportFormat,
    new_source_sha256: String,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    crate::sync::validation::validate_entity_id(existing_book_id)?;
    let _same_file = SameFileImport::claim(&new_source_sha256);
    let _mutation = sync.mutation_guard()?;

    let existing = super::query::query_book(db, existing_book_id)?;
    let (incoming_source_format, ext) = source_format_for_import(staged_path, format)?;
    let existing_source_format = existing
        .source_format
        .as_deref()
        .unwrap_or(&existing.format);
    if !existing_source_format.eq_ignore_ascii_case(&incoming_source_format) {
        return Err(AppError::Other("REPLACE_BOOK_FORMAT_MISMATCH".to_string()));
    }

    let data_dir = db
        .data_dir
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .clone();
    let is_text = existing.render_format.as_deref() == Some("text")
        || matches!(
            format,
            ImportFormat::Txt | ImportFormat::Markdown | ImportFormat::Html
        );
    let is_conversion = is_conversion_book(
        existing.render_format.as_deref(),
        existing.source_format.as_deref(),
    );

    // Extract format-specific metadata BEFORE acquiring the SQLite write lock.
    let mut new_pages: Option<i32> = None;
    let mut new_cover: Option<Vec<u8>> = None;
    let mut new_description: Option<String> = None;
    let mut new_language: Option<String> = None;
    let mut new_author: Option<String> = None;

    match format {
        ImportFormat::Epub => {
            let metadata = epub::extract_metadata(staged_path)?;
            new_pages = Some(epub::count_chapters(staged_path)? as i32);
            new_cover = metadata.cover_data;
            new_description = metadata.description;
            new_language = metadata.language;
            new_author = Some(metadata.author);
        }
        ImportFormat::Pdf => {
            let extracted = extract_pdf(staged_path, &existing.title);
            new_pages = Some(extracted.pages);
            new_cover = extracted.cover;
            new_description = extracted.description;
            new_author = Some(extracted.author);
        }
        ImportFormat::Mobi => {
            let embedded = super::mobi_meta::extract_metadata(staged_path).unwrap_or_default();
            new_cover = embedded.cover_data;
            new_description = embedded.description;
            new_author = embedded.author;
        }
        ImportFormat::Txt
        | ImportFormat::Markdown
        | ImportFormat::Html
        | ImportFormat::Fb2
        | ImportFormat::Fbz
        | ImportFormat::Cbz => {}
    }

    let cover_bytes = new_cover
        .filter(|bytes| !bytes.is_empty())
        .map(mutate::limit_imported_cover);
    let new_cover_path = cover_bytes
        .as_deref()
        .map(|bytes| crate::sync::covers::relative_path(&existing.id, bytes));

    let upgrade_author = normalize_book_author(&existing.author).is_none()
        && new_author
            .as_deref()
            .and_then(normalize_book_author)
            .is_some();
    let author_to_set = if upgrade_author { new_author } else { None };
    let description_to_set = new_description.filter(|desc| !desc.trim().is_empty());

    let subdir = if is_text { "sources" } else { "books" };
    let target_dir = data_dir.join(subdir);
    fs::create_dir_all(&target_dir)?;
    let repair = sync.repair_enabled();
    let mut new_filename =
        book_filename_with_hash(&existing.title, &existing.id, &new_source_sha256, &ext);
    // A rejected stamp must never roll back a previously published file.
    if repair && target_dir.join(&new_filename).try_exists()? {
        new_filename = format!("{}.{ext}", uuid::Uuid::new_v4());
    }
    let new_rel_path = format!("{subdir}/{new_filename}");
    let new_dest = target_dir.join(&new_filename);
    let cleanup = ImportFileCleanup::new([new_dest.clone()]);
    fs::copy(staged_path, &new_dest)?;

    let text_reanchor = if is_text {
        Some(plan_text_reanchoring(
            db,
            &existing,
            staged_path,
            &incoming_source_format,
        ))
    } else {
        None
    };

    let new_preparation_state = if is_text || is_conversion {
        "pending"
    } else {
        "ready"
    };
    let device = sync.self_device().to_string();
    let stamp = |tx: &rusqlite::Transaction<'_>, now: i64| {
        if !repair {
            return Ok(now);
        }
        let seen = merge::book_source::load(tx, &existing.id)?
            .ok_or_else(|| AppError::Other("SYNC_BOOK_SOURCE_MISSING".into()))?;
        let next = seen
            .clock
            .updated_at
            .checked_add(1)
            .ok_or_else(|| AppError::Other("SYNC_EVENT_TIMESTAMP_INVALID".into()))?;
        let ts = now.max(next);
        crate::sync::validation::ensure_valid_sync_timestamp(ts, "SYNC_EVENT_TIMESTAMP_INVALID")?;
        Ok(ts)
    };
    sync.with_stamped_tx(db, stamp, |tx, now, events| {
        let changed = tx.execute(
            "UPDATE books
             SET file_path = ?1,
                 source_file_path = ?1,
                 source_sha256 = ?2,
                 source_quality = CASE WHEN ?3 THEN 'complete' ELSE source_quality END,
                 preparation_state = ?4,
                 preparation_error = NULL,
                 updated_at = ?5,
                 updated_by_device = ?6
             WHERE id = ?7",
            params![
                new_rel_path,
                new_source_sha256,
                repair,
                new_preparation_state,
                now,
                device,
                existing.id,
            ],
        )?;
        if changed == 0 {
            return Err(AppError::Other("BOOK_NOT_FOUND".to_string()));
        }
        if repair {
            events.push(EventBody::BookSourceSet(BookSourcePayload {
                book: existing.id.clone(),
                file_path: new_rel_path.clone(),
                source_file_path: new_rel_path.clone(),
                source_sha256: Some(new_source_sha256.clone()),
                format: existing.format.clone(),
                source_format: existing_source_format.to_string(),
                render_format: existing
                    .render_format
                    .clone()
                    .unwrap_or_else(|| existing.format.clone()),
                conversion_version: existing.conversion_version,
            }));
        } else {
            events.push(EventBody::BookMetadataSet {
                book: existing.id.clone(),
                field: "file_path".to_string(),
                value: serde_json::Value::String(new_rel_path.clone()),
            });
        }

        if let Some(pages) = new_pages {
            tx.execute(
                "UPDATE books SET pages = ?1, updated_at = ?2, updated_by_device = ?3 WHERE id = ?4",
                params![pages, now, device, existing.id],
            )?;
            events.push(EventBody::BookMetadataSet {
                book: existing.id.clone(),
                field: "pages".to_string(),
                value: serde_json::Value::Number(pages.into()),
            });
        }

        if let (Some(cp), Some(bytes)) = (new_cover_path.as_deref(), cover_bytes.as_deref()) {
            tx.execute(
                "UPDATE books SET cover_path = ?1, cover_data = ?2, updated_at = ?3, updated_by_device = ?4 WHERE id = ?5",
                params![cp, bytes, now, device, existing.id],
            )?;
            events.push(EventBody::BookMetadataSet {
                book: existing.id.clone(),
                field: "cover_path".to_string(),
                value: serde_json::Value::String(cp.to_string()),
            });
        }

        if let Some(desc) = description_to_set.as_deref() {
            tx.execute(
                "UPDATE books SET description = ?1, updated_at = ?2, updated_by_device = ?3 WHERE id = ?4",
                params![desc, now, device, existing.id],
            )?;
            events.push(EventBody::BookMetadataSet {
                book: existing.id.clone(),
                field: "description".to_string(),
                value: serde_json::Value::String(desc.to_string()),
            });
        }

        if let Some(author) = author_to_set.as_deref() {
            tx.execute(
                "UPDATE books SET author = ?1, updated_at = ?2, updated_by_device = ?3 WHERE id = ?4",
                params![author, now, device, existing.id],
            )?;
            events.push(EventBody::BookMetadataSet {
                book: existing.id.clone(),
                field: "author".to_string(),
                value: serde_json::Value::String(author.to_string()),
            });
        }

        if let Some(lang) = new_language.as_deref() {
            tx.execute(
                "UPDATE books SET language = ?1 WHERE id = ?2",
                params![lang, existing.id],
            )?;
        }

        if let Some(plan) = &text_reanchor {
            for moved in &plan.highlights {
                let deleted = tx.execute(
                    "DELETE FROM highlights WHERE id = ?1 AND book_id = ?2 AND cfi_range = ?3",
                    params![moved.old_id, existing.id, moved.old_cfi],
                )?;
                if deleted > 0 {
                    merge::insert_tombstone(tx, entity::HIGHLIGHT, &moved.old_id, now)?;
                    events.push(EventBody::HighlightDelete {
                        id: moved.old_id.clone(),
                    });
                    let new_id = uuid::Uuid::new_v4().to_string();
                    tx.execute(
                        "INSERT INTO highlights (id, book_id, cfi_range, color, text_content, created_at, updated_at, updated_by_device)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7)",
                        params![
                            new_id,
                            existing.id,
                            moved.new_cfi,
                            moved.color,
                            moved.text_content,
                            now,
                            device,
                        ],
                    )?;
                    events.push(EventBody::HighlightAdd(HighlightPayload {
                        id: new_id,
                        book_id: existing.id.clone(),
                        cfi_range: moved.new_cfi.clone(),
                        color: moved.color.clone(),
                        text_content: Some(moved.text_content.clone()),
                    }));
                }
            }

            for note in &plan.notes {
                tx.execute(
                    "UPDATE notes SET location = ?1, updated_at = ?2, updated_by_device = ?3 WHERE id = ?4 AND book_id = ?5",
                    params![note.new_location, now, device, note.id, existing.id],
                )?;
                events.push(EventBody::NoteUpsert(NotePayload {
                    id: note.id.clone(),
                    book_id: Some(existing.id.clone()),
                    anchor_kind: note.anchor_kind.clone(),
                    normalized_word: note.normalized_word.clone(),
                    scope: note.scope.clone(),
                    location: Some(note.new_location.clone()),
                    selected_text: note.selected_text.clone(),
                    content: note.content.clone(),
                    content_format: note.content_format.clone(),
                    created_at: note.created_at,
                }));
            }

            if let Some(clamped_cfi) = plan.clamped_current_cfi.as_deref() {
                tx.execute(
                    "UPDATE books SET current_cfi = ?1, updated_at = ?2, updated_by_device = ?3 WHERE id = ?4",
                    params![clamped_cfi, now, device, existing.id],
                )?;
                events.push(EventBody::BookProgressSet {
                    book: existing.id.clone(),
                    progress: existing.progress,
                    cfi: Some(clamped_cfi.to_string()),
                });
            }
        }

        Ok(())
    })?;

    cleanup.commit();

    if let (Some(cp), Some(bytes)) = (new_cover_path.as_deref(), cover_bytes.as_deref()) {
        sync.queue_cover_write(db, &existing.id, bytes);
        thumbs::write_logged(db, &existing.id, cp, bytes);
    }

    if let Ok(local_dir) = db.local_data_dir() {
        // Open reader windows still range-read the previous keyed EPUB.
        // Only the next startup may reclaim it.
        cleanup_book_derived_caches(&local_dir, &existing.id);
    }

    // Remove the replaced local source file(s) best-effort once the new file is committed.
    let mut old_paths = vec![existing.file_path.clone()];
    if let Some(old_source) = existing.source_file_path.as_ref() {
        if old_source != &existing.file_path {
            old_paths.push(old_source.clone());
        }
    }
    for old_rel in old_paths {
        if old_rel != new_rel_path {
            if let Ok(abs) = db.resolve_path(&old_rel) {
                let _ = fs::remove_file(abs);
            }
        }
    }

    log::info!(
        "import_book: replaced source file of book {} -> {}",
        existing.id,
        new_rel_path
    );
    super::query::query_book(db, &existing.id)
}

/// Complete or cancel a pending same-book replacement identified by `token`.
#[tauri::command(async)]
pub fn resolve_book_replacement(
    token: String,
    action: ReplaceResolution,
    app: AppHandle,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<Option<Book>> {
    let pending = {
        let mut store = PENDING_REPLACEMENTS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        prune_expired_pending(&mut store);
        store.remove(&token)
    };

    if action == ReplaceResolution::Cancel {
        // Dropping `pending` removes the staged directory.
        return Ok(None);
    }

    let Some(pending) = pending else {
        return Err(AppError::Other("REPLACE_CANDIDATE_EXPIRED".to_string()));
    };

    match action {
        ReplaceResolution::ReplaceExisting => {
            let mut updated = do_replace_existing_book(
                &pending.existing_book_id,
                &pending.staged_path,
                pending.format,
                pending.source_sha256.clone(),
                &db,
                &sync,
            )?;
            schedule_post_import_jobs(&updated, &app, false);
            resolve_book_paths(&mut updated, &db, Some(&app))?;
            let _ = app.emit("book-imported", &updated);
            let _ = app.emit(
                "book-metadata-changed",
                serde_json::json!({
                    "id": updated.id,
                    "title": updated.title,
                    "author": updated.author,
                }),
            );
            Ok(Some(updated))
        }
        ReplaceResolution::ImportAsNew => {
            let staged_str = pending
                .staged_path
                .to_str()
                .ok_or_else(|| AppError::Other("BOOK_IMPORT_PATH_INVALID".to_string()))?;
            let _same_file = SameFileImport::claim(&pending.source_sha256);
            if let Some(mut book) = book_from_same_file(&db, &pending.source_sha256)? {
                prepare_again_now_the_file_is_here(&mut book, &db, &app)?;
                resolve_book_paths(&mut book, &db, Some(&app))?;
                return Ok(Some(book));
            }
            let _mutation = sync.mutation_guard()?;
            let mut book = import_format_with_hash(
                staged_str,
                pending.format,
                pending.source_sha256.clone(),
                &db,
                &sync,
            )?;
            schedule_post_import_jobs(&book, &app, true);
            resolve_book_paths(&mut book, &db, Some(&app))?;
            let _ = app.emit("book-imported", &book);
            Ok(Some(book))
        }
        ReplaceResolution::Cancel => Ok(None),
    }
}

#[cfg(test)]
mod replace_tests {
    use super::*;
    use crate::db::Db;
    use tempfile::TempDir;

    fn setup() -> (TempDir, Db, SyncWriter) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let sync = SyncWriter::new("dev-A".to_string());
        (dir, db, sync)
    }

    fn write_minimal_epub(
        path: &Path,
        title: &str,
        author: &str,
        chapters: &[(&str, &str)],
        description: Option<&str>,
    ) {
        let file = fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let stored = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        zip.start_file("mimetype", stored).unwrap();
        zip.write_all(b"application/epub+zip").unwrap();

        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file("META-INF/container.xml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
        )
        .unwrap();

        let mut manifest = String::new();
        let mut spine = String::new();
        for (idx, (name, _)) in chapters.iter().enumerate() {
            manifest.push_str(&format!(
                r#"<item id="ch{idx}" href="{name}" media-type="application/xhtml+xml"/>"#
            ));
            spine.push_str(&format!(r#"<itemref idref="ch{idx}"/>"#));
        }
        let desc_xml = description
            .map(|d| format!("<dc:description>{d}</dc:description>"))
            .unwrap_or_default();
        let opf = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>{title}</dc:title>
    <dc:creator>{author}</dc:creator>
    {desc_xml}
  </metadata>
  <manifest>{manifest}</manifest>
  <spine>{spine}</spine>
</package>"#
        );
        zip.start_file("OEBPS/content.opf", opts).unwrap();
        zip.write_all(opf.as_bytes()).unwrap();

        for (name, body) in chapters {
            zip.start_file(format!("OEBPS/{name}"), opts).unwrap();
            let xhtml = format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><p>{body}</p></body></html>"#
            );
            zip.write_all(xhtml.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn normalize_title_and_author_handles_punctuation_width_and_placeholders() {
        assert_eq!(
            normalize_book_title("  《三体（精校版）》 "),
            normalize_book_title("三体 (精校版)")
        );
        assert_eq!(
            normalize_book_title("Dune:  Messiah"),
            normalize_book_title("dune：messiah")
        );
        assert_eq!(normalize_book_title(""), None);
        assert_eq!(normalize_book_title("  Untitled  "), None);
        assert_eq!(normalize_book_title("未命名"), None);
        assert_eq!(normalize_book_title("无标题"), None);

        assert_eq!(normalize_book_author("Unknown Author"), None);
        assert_eq!(normalize_book_author("佚名"), None);
        let a = normalize_book_author("George Orwell").unwrap();
        let b = normalize_book_author("Orwell, George").unwrap();
        assert!(authors_match(&a, &b));
        assert!(!authors_match("george orwell", "aldous huxley"));
    }

    #[test]
    fn find_replace_candidate_requires_same_format_author_and_uniqueness() {
        let (dir, db, sync) = setup();
        let epub1 = dir.path().join("dune.epub");
        write_minimal_epub(
            &epub1,
            "Dune",
            "Frank Herbert",
            &[("ch1.xhtml", "First edition.")],
            None,
        );
        let Imported::New(book1) = do_import_from_path(epub1.to_str().unwrap(), &db, &sync).unwrap()
        else {
            panic!("expected new book");
        };

        // Exact normalized match + same format hits book1.
        let found = find_replace_candidate(&db, "  《DUNE》 ", "Herbert, Frank", "epub").unwrap();
        assert_eq!(found.as_ref().map(|b| b.id.as_str()), Some(book1.id.as_str()));

        // A title cleaned since the import still matches the file's own title.
        let rename = |title: &str| {
            db.conn
                .lock()
                .unwrap()
                .execute("UPDATE books SET title = ?1 WHERE id = ?2", params![title, book1.id])
                .unwrap();
        };
        rename("Cleaned");
        assert!(find_replace_candidate(&db, "Dune", "Frank Herbert", "epub")
            .unwrap()
            .is_some());
        rename("Dune");

        // Different format must not match.
        assert!(find_replace_candidate(&db, "Dune", "Frank Herbert", "pdf")
            .unwrap()
            .is_none());

        // Different author when both known must not match.
        assert!(find_replace_candidate(&db, "Dune", "Someone Else", "epub")
            .unwrap()
            .is_none());

        // Generic title never matches.
        assert!(find_replace_candidate(&db, "Untitled", "Frank Herbert", "epub")
            .unwrap()
            .is_none());

        // Adding a second book with the same title + author + format makes matching ambiguous -> None.
        let epub2 = dir.path().join("dune-alt.epub");
        write_minimal_epub(
            &epub2,
            "Dune",
            "Frank Herbert",
            &[("ch1.xhtml", "Second edition.")],
            None,
        );
        let _ = do_import_from_path(epub2.to_str().unwrap(), &db, &sync).unwrap();
        assert!(find_replace_candidate(&db, "Dune", "Frank Herbert", "epub")
            .unwrap()
            .is_none());
    }

    #[test]
    fn stage_replace_candidate_reports_counts_and_cleans_up_on_drop() {
        let (dir, db, sync) = setup();
        let v1 = dir.path().join("walden-v1.epub");
        write_minimal_epub(
            &v1,
            "Walden",
            "Henry David Thoreau",
            &[("ch1.xhtml", "I went to the woods.")],
            None,
        );
        let Imported::New(book) = do_import_from_path(v1.to_str().unwrap(), &db, &sync).unwrap()
        else {
            panic!("expected new book");
        };

        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO highlights (id, book_id, cfi_range, color, text_content, created_at, updated_at, updated_by_device)
                 VALUES ('h1', ?1, 'epubcfi(/6/2!/4/2)', 'yellow', 'I went to the woods.', 10, 10, 'dev-A')",
                params![book.id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO notes (id, book_id, anchor_kind, scope, location, selected_text, content, content_format, created_at, updated_at, updated_by_device)
                 VALUES ('n1', ?1, 'selection', 'book', 'epubcfi(/6/2!/4/2)', 'I went to the woods.', 'Classic opening', 'plain', 10, 10, 'dev-A')",
                params![book.id],
            )
            .unwrap();
        }

        let v2 = dir.path().join("walden-v2.epub");
        write_minimal_epub(
            &v2,
            "Walden",
            "Henry David Thoreau",
            &[
                ("ch1.xhtml", "I went to the woods because I wished to live deliberately."),
                ("ch2.xhtml", "Economy."),
            ],
            Some("Revised edition"),
        );
        let hash2 = source_sha256(&v2).unwrap();
        let candidate = try_stage_replace_candidate(&v2, ImportFormat::Epub, &hash2, &db, None)
            .unwrap()
            .expect("expected replace candidate");

        assert_eq!(candidate.existing_book.id, book.id);
        assert_eq!(candidate.highlight_count, 1);
        assert_eq!(candidate.note_count, 1);

        let staged_dir = {
            let mut store = PENDING_REPLACEMENTS.lock().unwrap();
            let pending = store.remove(&candidate.token).expect("pending entry");
            assert!(pending.staged_path.is_file());
            let dir_path = pending.staged_dir.clone();
            drop(pending);
            dir_path
        };
        assert!(!staged_dir.exists(), "staged temp dir must be cleaned up on drop");
    }

    #[test]
    fn replace_existing_epub_preserves_progress_notes_vocab_and_clears_caches() {
        let (dir, db, sync) = setup();
        let v1 = dir.path().join("1984-v1.epub");
        write_minimal_epub(
            &v1,
            "Nineteen Eighty-Four",
            "George Orwell",
            &[("ch1.xhtml", "It was a bright cold day in April.")],
            None,
        );
        let Imported::New(book) = do_import_from_path(v1.to_str().unwrap(), &db, &sync).unwrap()
        else {
            panic!("expected new book");
        };
        let old_abs = db.resolve_path(&book.file_path).unwrap();
        assert!(old_abs.is_file());

        // Populate reading progress, highlight, note, vocab word, chat, and reading session.
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE books SET status = 'reading', progress = 42, current_cfi = 'epubcfi(/6/2!/4/2)' WHERE id = ?1",
                params![book.id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO highlights (id, book_id, cfi_range, color, text_content, created_at, updated_at, updated_by_device)
                 VALUES ('h1', ?1, 'epubcfi(/6/2!/4/2)', 'amber', 'bright cold day', 100, 100, 'dev-A')",
                params![book.id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO notes (id, book_id, anchor_kind, scope, location, selected_text, content, content_format, created_at, updated_at, updated_by_device)
                 VALUES ('n1', ?1, 'selection', 'book', 'epubcfi(/6/2!/4/2)', 'bright cold day', 'Atmosphere', 'plain', 100, 100, 'dev-A')",
                params![book.id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO vocab_words (id, word, book_id, definition, context_sentence, mastery, created_at, updated_at, updated_by_device)
                 VALUES ('v1', 'bright', ?1, 'shining', 'It was a bright cold day.', 'learning', 100, 100, 'dev-A')",
                params![book.id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO chats (id, book_id, title, created_at, updated_at, updated_by_device)
                 VALUES ('c1', ?1, 'Opening discussion', 100, 100, 'dev-A')",
                params![book.id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reading_sessions (id, book_id, started_at, ended_at, active_seconds, created_at)
                 VALUES ('rs1', ?1, 100000, 700000, 600, 700000)",
                params![book.id],
            )
            .unwrap();
        }

        // Plant a stale prepared cache file to ensure replacement cleans it.
        let local_dir = db.local_data_dir().unwrap();
        let stale_prepared = prepared_document_path(&local_dir, &book.id);
        fs::create_dir_all(stale_prepared.parent().unwrap()).unwrap();
        fs::write(&stale_prepared, b"{}").unwrap();
        assert!(stale_prepared.is_file());

        let v2 = dir.path().join("1984-v2.epub");
        write_minimal_epub(
            &v2,
            "Nineteen Eighty-Four",
            "George Orwell",
            &[
                ("ch1.xhtml", "It was a bright cold day in April, and the clocks were striking thirteen."),
                ("ch2.xhtml", "Winston Smith."),
            ],
            Some("Clean proofread edition"),
        );
        let hash2 = source_sha256(&v2).unwrap();

        let updated = do_replace_existing_book(
            &book.id,
            &v2,
            ImportFormat::Epub,
            hash2.clone(),
            &db,
            &sync,
        )
        .unwrap();

        assert_eq!(updated.id, book.id);
        assert_eq!(updated.progress, 42);
        assert_eq!(updated.status, "reading");
        assert_eq!(updated.current_cfi.as_deref(), Some("epubcfi(/6/2!/4/2)"));
        assert_eq!(updated.pages, Some(2));
        assert_eq!(updated.source_sha256.as_deref(), Some(hash2.as_str()));
        assert_eq!(updated.description.as_deref(), Some("Clean proofread edition"));
        assert_ne!(updated.file_path, book.file_path);
        assert!(db.resolve_path(&updated.file_path).unwrap().is_file());
        assert!(!old_abs.exists());
        assert!(!stale_prepared.exists(), "stale prepared cache must be cleared");

        let conn = db.reader();
        let total_books: i64 = conn.query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0)).unwrap();
        let hl_count: i64 = conn.query_row("SELECT COUNT(*) FROM highlights WHERE book_id = ?1", params![book.id], |r| r.get(0)).unwrap();
        let note_count: i64 = conn.query_row("SELECT COUNT(*) FROM notes WHERE book_id = ?1", params![book.id], |r| r.get(0)).unwrap();
        let vocab_count: i64 = conn.query_row("SELECT COUNT(*) FROM vocab_words WHERE book_id = ?1", params![book.id], |r| r.get(0)).unwrap();
        let chat_count: i64 = conn.query_row("SELECT COUNT(*) FROM chats WHERE book_id = ?1", params![book.id], |r| r.get(0)).unwrap();
        let session_count: i64 = conn.query_row("SELECT COUNT(*) FROM reading_sessions WHERE book_id = ?1", params![book.id], |r| r.get(0)).unwrap();
        assert_eq!(total_books, 1);
        assert_eq!(hl_count, 1);
        assert_eq!(note_count, 1);
        assert_eq!(vocab_count, 1);
        assert_eq!(chat_count, 1);
        assert_eq!(session_count, 1);
    }

    #[test]
    fn replacement_rolls_back_if_source_clock_cannot_be_outranked() {
        let (dir, db, sync) = setup();
        let sync = sync.with_repair();
        let original = dir.path().join("original.epub");
        write_minimal_epub(&original, "Story", "Author", &[("a.xhtml", "Old")], None);
        let Imported::New(book) =
            do_import_from_path(original.to_str().unwrap(), &db, &sync).unwrap()
        else {
            panic!("new")
        };
        sync.set_should_queue(true);
        let replacement = dir.path().join("replacement.epub");
        write_minimal_epub(&replacement, "Story", "Author", &[("a.xhtml", "New")], None);
        let hash = source_sha256(&replacement).unwrap();
        let published = dir.path().join("books").join(book_filename_with_hash(
            &book.title,
            &book.id,
            &hash,
            "epub",
        ));
        fs::write(&published, b"previously published").unwrap();
        for stamp in [
            crate::time::now_ms() + crate::sync::validation::MAX_FUTURE_CLOCK_SKEW_MS + 60_000,
            i64::MAX,
        ] {
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "UPDATE book_field_clocks SET updated_at=?1 WHERE field='source'",
                    [stamp],
                )
                .unwrap();
            let read = || {
                crate::sync::merge::book_source::load(&db.reader(), &book.id)
                    .unwrap()
                    .unwrap()
            };
            let before = read();
            assert!(do_replace_existing_book(
                &book.id,
                &replacement,
                ImportFormat::Epub,
                source_sha256(&replacement).unwrap(),
                &db,
                &sync
            )
            .is_err());
            assert_eq!(fs::read(&published).unwrap(), b"previously published");
            assert_eq!(read(), before);
            assert!(db.resolve_path(&before.source.file_path).unwrap().is_file());
            assert_eq!(
                db.reader()
                    .query_row("SELECT COUNT(*) FROM _pending_publish", [], |r| r
                        .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
    }

    #[test]
    fn replacement_outranks_peer_source_in_outbox_and_replay() {
        use crate::sync::{log::EventLog, merge::book_source, replay::ReplayEngine};
        let (dir, db, sync) = setup();
        let sync = sync.with_repair();
        let original = dir.path().join("original.epub");
        write_minimal_epub(&original, "Story", "Author", &[("a.xhtml", "Old")], None);
        let Imported::New(book) =
            do_import_from_path(original.to_str().unwrap(), &db, &sync).unwrap()
        else {
            panic!("new")
        };
        let ahead = crate::time::now_ms() + 60_000;
        let log = |root: &Path, device: &str| {
            EventLog::open(&root.join(format!("logs/{device}.jsonl")), device, false).unwrap()
        };
        log(dir.path(), "dev-C")
            .append(
                EventBody::BookMetadataSet {
                    book: book.id.clone(),
                    field: "file_path".into(),
                    value: "books/replayed.epub".into(),
                },
                ahead,
            )
            .unwrap();
        let replay = |root: &Path, device: &str, db: &Db| {
            ReplayEngine::new(
                root.into(),
                device.into(),
                std::sync::Arc::new(log(root, device)),
            )
            .with_repair()
            .tick(db)
            .unwrap();
        };
        replay(dir.path(), "dev-A", &db);
        let read = |db: &Db| book_source::load(&db.reader(), &book.id).unwrap().unwrap();
        assert_eq!(read(&db).quality, "provisional");
        let peer = TempDir::new().unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "VACUUM INTO ?1",
                [peer.path().join(crate::db::DB_FILE_NAME).to_str().unwrap()],
            )
            .unwrap();
        let second = Db::init(peer.path()).unwrap();
        assert_eq!(read(&second).clock.updated_at, ahead);
        sync.set_should_queue(true);
        let replacement = dir.path().join("replacement.epub");
        write_minimal_epub(&replacement, "Story", "Author", &[("a.xhtml", "New")], None);
        do_replace_existing_book(
            &book.id,
            &replacement,
            ImportFormat::Epub,
            source_sha256(&replacement).unwrap(),
            &db,
            &sync,
        )
        .unwrap();
        let (ts, json): (i64, String) = db
            .reader()
            .query_row(
                "SELECT ts,body_json FROM _pending_publish ORDER BY rowid LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(ts > ahead);
        assert_eq!(read(&db).clock.updated_at, ts);
        let body: EventBody = serde_json::from_str(&json).unwrap();
        assert!(matches!(body, EventBody::BookSourceSet(_)));
        // Model the enabled writer envelope while the shipping version remains 18.
        let mut event = log(peer.path(), "dev-A").append(body, ts).unwrap();
        event.v = 19;
        event.extra.insert("writer_v".into(), 19.into());
        event.extra.insert("min_reader".into(), 19.into());
        fs::write(
            peer.path().join("logs/dev-A.jsonl"),
            format!("{}\n", serde_json::to_string(&event).unwrap()),
        )
        .unwrap();
        replay(peer.path(), "dev-B", &second);
        assert_eq!(read(&second).quality, "complete");
        assert_eq!(read(&second), read(&db));
    }

    #[test]
    fn path_replay_then_explicit_replacement_restores_keyed_availability() {
        let (dir, db, sync) = setup();
        let sync = sync.with_repair();
        let original = dir.path().join("original.epub");
        write_minimal_epub(&original, "Story", "Author", &[("a.xhtml", "Old")], None);
        let Imported::New(book) =
            do_import_from_path(original.to_str().unwrap(), &db, &sync).unwrap()
        else {
            panic!("new")
        };
        let data = db.data_dir().unwrap();
        let peer =
            crate::sync::log::EventLog::open(&data.join("logs/peer-a.jsonl"), "peer-a", false)
                .unwrap();
        let own = crate::sync::log::EventLog::open(
            &data.join("logs/dev-local.jsonl"),
            "dev-local",
            false,
        )
        .unwrap();
        peer.append(
            EventBody::BookMetadataSet {
                book: book.id.clone(),
                field: "file_path".into(),
                value: "books/replayed.epub".into(),
            },
            crate::time::now_ms() + 1000,
        )
        .unwrap();
        crate::sync::replay::ReplayEngine::new(data, "dev-local".into(), std::sync::Arc::new(own))
            .with_repair()
            .tick(&db)
            .unwrap();
        assert_eq!(
            crate::sync::merge::book_source::load(&db.reader(), &book.id)
                .unwrap()
                .unwrap()
                .quality,
            "provisional"
        );
        let replacement = dir.path().join("replacement.epub");
        write_minimal_epub(&replacement, "Story", "Author", &[("a.xhtml", "New")], None);
        let hash = source_sha256(&replacement).unwrap();
        do_replace_existing_book(&book.id, &replacement, ImportFormat::Epub, hash, &db, &sync)
            .unwrap();
        let repaired = crate::sync::merge::book_source::load(&db.reader(), &book.id)
            .unwrap()
            .unwrap();
        assert_eq!(repaired.quality, "complete");
        let mut opened = super::super::query::query_book(&db, &book.id).unwrap();
        super::super::query::resolve_paths_with_cache(&mut opened, &db, None, true).unwrap();
        assert!(opened.available);
    }

    #[test]
    fn replace_existing_txt_reanchors_shifted_highlights_and_linked_notes_without_dropping_missing() {
        let (dir, db, sync) = setup();
        let v1_text = "Chapter 1\n\nI went to the woods.\n\nOld paragraph removed later.";
        let v1 = dir.path().join("Walden.txt");
        fs::write(&v1, v1_text).unwrap();

        let Imported::New(book) = do_import_from_path(v1.to_str().unwrap(), &db, &sync).unwrap()
        else {
            panic!("expected new book");
        };

        let quote1 = "I went to the woods.";
        let start1 = utf16_offset_at_byte(v1_text, v1_text.find(quote1).unwrap());
        let end1 = start1 + quote1.encode_utf16().count();
        let cfi1 = format!("textloc:v2:{start1}:{end1}");

        let quote2 = "Old paragraph removed later.";
        let start2 = utf16_offset_at_byte(v1_text, v1_text.find(quote2).unwrap());
        let end2 = start2 + quote2.encode_utf16().count();
        let cfi2 = format!("textloc:v2:{start2}:{end2}");

        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE books SET status = 'reading', progress = 50, current_cfi = ?2, preparation_state = 'ready' WHERE id = ?1",
                params![book.id, cfi1],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO highlights (id, book_id, cfi_range, color, text_content, created_at, updated_at, updated_by_device)
                 VALUES ('h1', ?1, ?2, 'yellow', ?3, 10, 10, 'dev-A')",
                params![book.id, cfi1, quote1],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO notes (id, book_id, anchor_kind, scope, location, selected_text, content, content_format, created_at, updated_at, updated_by_device)
                 VALUES ('n1', ?1, 'selection', 'book', ?2, ?3, 'Keep linked!', 'plain', 10, 10, 'dev-A')",
                params![book.id, cfi1, quote1],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO highlights (id, book_id, cfi_range, color, text_content, created_at, updated_at, updated_by_device)
                 VALUES ('h2', ?1, ?2, 'blue', ?3, 11, 11, 'dev-A')",
                params![book.id, cfi2, quote2],
            )
            .unwrap();
        }

        // Revised edition inserts a preface before Chapter 1 and removes the second paragraph.
        let v2_text = "Preface: Proofread Edition\n\nChapter 1\n\nI went to the woods.\n\nNew ending.";
        let v2 = dir.path().join("Walden.txt");
        fs::write(&v2, v2_text).unwrap();
        let hash2 = source_sha256(&v2).unwrap();

        let updated = do_replace_existing_book(
            &book.id,
            &v2,
            ImportFormat::Txt,
            hash2,
            &db,
            &sync,
        )
        .unwrap();

        assert_eq!(updated.preparation_state, "pending");
        assert_eq!(updated.progress, 50);

        let expected_start1 = utf16_offset_at_byte(v2_text, v2_text.find(quote1).unwrap());
        let expected_end1 = expected_start1 + quote1.encode_utf16().count();
        let expected_cfi1 = format!("textloc:v2:{expected_start1}:{expected_end1}");
        assert_ne!(expected_cfi1, cfi1);

        let conn = db.reader();
        let moved_hl_cfi: String = conn
            .query_row(
                "SELECT cfi_range FROM highlights WHERE book_id = ?1 AND text_content = ?2",
                params![book.id, quote1],
                |r| r.get(0),
            )
            .unwrap();
        let moved_note_loc: String = conn
            .query_row(
                "SELECT location FROM notes WHERE id = 'n1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(moved_hl_cfi, expected_cfi1);
        assert_eq!(moved_note_loc, expected_cfi1, "linked note must follow re-anchored highlight");

        // Second highlight whose text was deleted in v2 must still be preserved (never lost).
        let preserved_text: String = conn
            .query_row(
                "SELECT text_content FROM highlights WHERE id = 'h2'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(preserved_text, quote2);
    }
}
