use super::*;
use crate::commands::ocr::{assets, resolver};
use crate::commands::remote_sync::Delivery;
use crate::sync::merge::book_source::{self, Observed};

pub(super) fn cover_blob_to_data_uri(bytes: &[u8]) -> String {
    let mime = if bytes.starts_with(b"\x89PNG") {
        "image/png"
    } else if bytes.starts_with(b"\xFF\xD8\xFF") {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if thumbs::is_svg(bytes) {
        "image/svg+xml"
    } else {
        "image/png"
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    format!("data:{mime};base64,{b64}")
}

/// The `books` columns `row_to_book` reads, named in exactly one place.
/// Qualified with the table so they stay unambiguous under the collection
/// JOIN; SQLite still names the *result* columns without the prefix, which is
/// what the lookups in `row_to_book` use.
///
/// The cover bytes are not in here: only `list_books`/`get_book` with
/// `full_cover` read them, and they append the column themselves.
pub(super) const BOOK_COLUMNS: &str = "books.id, books.title, books.author, books.description, books.cover_path, books.file_path, books.format, books.source_format, books.render_format, books.source_file_path, books.source_sha256, books.conversion_version, books.genre, books.pages, books.status, books.progress, books.current_cfi, books.created_at, books.updated_at, books.preparation_state, books.preparation_error, books.language";

/// Map a `books` row selected with [`BOOK_COLUMNS`] to a `Book`.
///
/// Columns are looked up by name, not position. This used to be three
/// hand-maintained copies of a 22-entry index list, and one of them had
/// already drifted out of order — a swap between two TEXT columns is
/// something neither the compiler nor any test would have caught.
pub(super) fn row_to_book(
    row: &rusqlite::Row<'_>,
    cover_data: Option<String>,
) -> rusqlite::Result<Book> {
    let cover_path: Option<String> = row.get("cover_path")?;
    Ok(Book {
        has_cover: thumbs::has_cover(cover_path.as_deref()),
        cover_thumb: None,
        id: row.get("id")?,
        title: row.get("title")?,
        author: row.get("author")?,
        description: row.get("description")?,
        cover_path,
        file_path: row.get("file_path")?,
        format: row.get("format")?,
        source_format: row.get("source_format")?,
        render_format: row.get("render_format")?,
        source_file_path: row.get("source_file_path")?,
        source_sha256: row.get("source_sha256")?,
        conversion_version: row
            .get::<_, Option<i32>>("conversion_version")?
            .unwrap_or(0),
        preparation_state: row.get("preparation_state")?,
        preparation_error: row.get("preparation_error")?,
        language: row.get("language")?,
        genre: row.get("genre")?,
        pages: row.get("pages")?,
        status: row.get("status")?,
        progress: row.get("progress")?,
        current_cfi: row.get("current_cfi")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        available: true,
        file_missing: false,
        cover_data,
    })
}

/// Resolve relative paths in a Book to absolute using data_dir,
/// and check whether the book file is locally available.
///
/// `app` powers self-healing for converted books (re-scheduling a conversion
/// whose artifact vanished); pass `None` where no `AppHandle` exists and the
/// repair will wait for the next startup resume instead.
pub(super) fn resolve_book_paths(
    book: &mut Book,
    db: &Db,
    app: Option<&AppHandle>,
) -> AppResult<()> {
    resolve_paths_with_cache(book, db, app, crate::sync::SYNC_REPAIR_ENABLED)
}

pub(super) fn resolve_paths_with_cache(
    book: &mut Book,
    db: &Db,
    app: Option<&AppHandle>,
    keyed: bool,
) -> AppResult<()> {
    let original = keyed.then(|| book.file_path.clone());
    resolve_paths(book, db, app, keyed, None)?;
    if let Some(original) = original.filter(|_| book.available) {
        if db.resolve_path(&original)? != Path::new(&book.file_path) {
            return Ok(());
        }
        let path = Path::new(&book.file_path);
        book.available = icloud::file_readability(path) == icloud::FileAvailability::Available
            && source_sha256(path).is_ok_and(|hash| Some(&hash) == book.source_sha256.as_ref());
    }
    Ok(())
}

fn is_pdf_source(book: &Book) -> bool {
    book.source_format
        .as_deref()
        .unwrap_or(&book.format)
        .eq_ignore_ascii_case("pdf")
}

fn resolve_paths(
    book: &mut Book,
    db: &Db,
    app: Option<&AppHandle>,
    keyed: bool,
    listed: Option<&assets::ListedAssets>,
) -> AppResult<()> {
    if keyed && source_identity_unavailable(db, &book.id)? {
        // A path that can't be resolved is a missing file, not one to wait for.
        db.resolve_path(&book.file_path)?;
        book.available = false;
        return Ok(());
    }
    // A converted book (EPUB render format from a non-EPUB source) reads from
    // the local, non-synced converted artifact once preparation is `ready`.
    // The synced `file_path` still points at the source blob and is used by
    // the conversion job; the reader must fetch the local EPUB instead.
    let converted = convert_prepare::is_conversion_book(
        book.render_format.as_deref(),
        book.source_format.as_deref(),
    );
    if converted && book.preparation_state == "ready" {
        let local_dir = db.local_data_dir()?;
        if let Some(artifact) = convert_prepare::reader_artifact(&local_dir, book, keyed) {
            book.file_path = artifact.to_string_lossy().to_string();
            if let Some(ref cover) = book.cover_path {
                if cover != "none" {
                    book.cover_path = Some(db.resolve_path(cover)?.to_string_lossy().to_string());
                }
            }
            // The converted EPUB lives locally, so it is always available.
            book.available = true;
            return Ok(());
        }
        // Artifact missing despite a `ready` row (cache cleared, or a
        // CONVERSION_VERSION bump moved the expected path): self-heal by
        // re-pending the job so the UI shows the preparing overlay instead of
        // handing foliate the raw source bytes labelled as EPUB.
        if convert_prepare::repend_missing_artifact(db, &book.id, keyed.then_some(book))? {
            if let Some(app) = app {
                convert_prepare::schedule_book_conversion(app.clone(), book.id.clone());
            }
        }
        book.preparation_state = "pending".to_string();
        book.preparation_error = None;
    }
    if is_pdf_source(book) {
        let data_dir = db.data_dir()?;
        let path = match listed {
            Some(assets) => resolver::listed_pdf_path(&data_dir, book, assets)?,
            None => {
                let resolved = resolver::resolve_active_asset(&db.reader(), &data_dir, &book.id)?;
                if !keyed
                    || resolved.asset.as_ref().is_some_and(|asset| {
                        Some(&asset.source_sha256) == book.source_sha256.as_ref()
                            && icloud::file_readability(&resolved.absolute_path)
                                == icloud::FileAvailability::Available
                            && source_sha256(&resolved.absolute_path)
                                .is_ok_and(|hash| hash == asset.content_sha256)
                    })
                {
                    resolved.absolute_path
                } else {
                    // The caller verifies the original against the book hash.
                    db.resolve_path(&book.file_path)?
                }
            }
        };
        book.file_path = path.to_string_lossy().to_string();
        if let Some(ref cover) = book.cover_path {
            if cover != "none" {
                book.cover_path = Some(db.resolve_path(cover)?.to_string_lossy().to_string());
            }
        }
        book.available = icloud::is_file_downloaded(std::path::Path::new(&book.file_path));
        return Ok(());
    }
    book.file_path = db
        .resolve_path(&book.file_path)?
        .to_string_lossy()
        .to_string();
    if let Some(ref cover) = book.cover_path {
        if cover != "none" {
            book.cover_path = Some(db.resolve_path(cover)?.to_string_lossy().to_string());
        }
    }
    book.available =
        !(keyed && converted) && icloud::is_file_downloaded(std::path::Path::new(&book.file_path));
    Ok(())
}

pub(super) fn source_identity_unavailable(db: &Db, book_id: &str) -> AppResult<bool> {
    let conn = db.reader();
    conn.query_row(
        "SELECT source_quality IN ('conflicting', 'provisional') OR
                source_sha256 IS NULL
         FROM books WHERE id=?1",
        [book_id],
        |row| row.get(0),
    )
    .map_err(Into::into)
}

#[cfg(test)]
pub(crate) fn query_books(
    db: &Db,
    filter: Option<&str>,
    search: Option<&str>,
    collection_id: Option<&str>,
    cursor: Option<&str>,
    limit: usize,
) -> AppResult<BookPage> {
    query_books_sorted(
        db,
        filter,
        search,
        collection_id,
        cursor,
        limit,
        false,
        false,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn query_books_sorted(
    db: &Db,
    filter: Option<&str>,
    search: Option<&str>,
    collection_id: Option<&str>,
    cursor: Option<&str>,
    limit: usize,
    manual: bool,
    full_cover: bool,
) -> AppResult<BookPage> {
    // `limit` arrives straight from the command. Zero used to panic on
    // `books[limit - 1]` once a row came back, and a huge value overflowed
    // `limit + 1` below.
    let limit = limit.clamp(1, MAX_PAGE_SIZE);
    let conn = db.reader();

    let from_clause = if collection_id.is_some() {
        "books INNER JOIN collection_books cb ON cb.book_id = books.id"
    } else {
        "books"
    };

    let mut conditions: Vec<String> = Vec::new();
    let mut param_values: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();

    if let Some(cid) = collection_id {
        conditions.push("cb.collection_id = ?".to_string());
        param_values.push(Box::new(cid.to_string()));
    }

    if let Some(f) = filter {
        match f {
            "reading" | "finished" | "unread" => {
                conditions.push("books.status = ?".to_string());
                param_values.push(Box::new(f.to_string()));
            }
            "all" => {}
            genre => {
                conditions.push("books.genre = ?".to_string());
                param_values.push(Box::new(genre.to_string()));
            }
        }
    }

    if let Some(q) = search {
        if !q.is_empty() {
            conditions.push(
                r"(lantern_lower(books.title) LIKE ? ESCAPE '\' OR lantern_lower(books.author) LIKE ? ESCAPE '\')"
                    .to_string(),
            );
            let pattern = crate::db::sqlite_contains_pattern(q);
            param_values.push(Box::new(pattern.clone()));
            param_values.push(Box::new(pattern));
        }
    }

    // Cursor: "updated_at:id" — books older than cursor position.
    if let Some(c) = cursor.filter(|_| !manual) {
        if let Some((ts_str, cid)) = c.split_once(':') {
            if let Ok(ts) = ts_str.parse::<i64>() {
                conditions.push(
                    "(books.updated_at < ? OR (books.updated_at = ? AND books.id > ?))".to_string(),
                );
                param_values.push(Box::new(ts));
                param_values.push(Box::new(ts));
                param_values.push(Box::new(cid.to_string()));
            }
        }
    }

    let where_clause = if conditions.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", conditions.join(" AND "))
    };

    // Count conditions = same as main conditions but without cursor.
    let count_where = {
        let mut cc: Vec<String> = Vec::new();
        if let Some(cid) = collection_id {
            cc.push("cb.collection_id = ?".to_string());
            let _ = cid;
        }
        if let Some(f) = filter {
            match f {
                "reading" | "finished" | "unread" => cc.push("books.status = ?".to_string()),
                "all" => {}
                _ => cc.push("books.genre = ?".to_string()),
            }
        }
        if search.is_some_and(|q| !q.is_empty()) {
            cc.push(
                r"(lantern_lower(books.title) LIKE ? ESCAPE '\' OR lantern_lower(books.author) LIKE ? ESCAPE '\')"
                    .to_string(),
            );
        }
        if cc.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", cc.join(" AND "))
        }
    };
    let count_sql = format!("SELECT COUNT(*) FROM {from_clause}{count_where}");
    let mut count_params: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();
    if let Some(cid) = collection_id {
        count_params.push(Box::new(cid.to_string()));
    }
    if let Some(f) = filter {
        match f {
            "reading" | "finished" | "unread" | "all" => {
                if f != "all" {
                    count_params.push(Box::new(f.to_string()));
                }
            }
            _ => {
                count_params.push(Box::new(f.to_string()));
            }
        }
    }
    if let Some(q) = search {
        if !q.is_empty() {
            let pattern = crate::db::sqlite_contains_pattern(q);
            count_params.push(Box::new(pattern.clone()));
            count_params.push(Box::new(pattern));
        }
    }
    let count_refs: Vec<&dyn rusqlite::types::ToSql> =
        count_params.iter().map(|p| p.as_ref()).collect();
    let total: usize = conn.query_row(&count_sql, count_refs.as_slice(), |r| r.get(0))?;

    // Main query with cursor + limit.
    let cover = cover_column(full_cover);
    let sql = if manual {
        // Keep wide book rows out of the shelf-wide sort. The join does not
        // guarantee page order, so apply the same tie-breaks again.
        let order = "mo.position IS NULL, mo.position ASC, books.updated_at DESC, books.id ASC";
        format!(
            "WITH page AS MATERIALIZED (
                SELECT books.id, mo.position FROM {from_clause}
                LEFT JOIN book_manual_order mo ON mo.book_id = books.id
                {where_clause} ORDER BY {order} LIMIT ? OFFSET ?
             )
             SELECT {BOOK_COLUMNS}{cover} FROM page mo CROSS JOIN books ON books.id = mo.id
             ORDER BY {order}"
        )
    } else {
        format!(
            "SELECT {BOOK_COLUMNS}{cover} FROM {from_clause}{where_clause}
             ORDER BY books.updated_at DESC, books.id ASC LIMIT ?"
        )
    };
    param_values.push(Box::new((limit + 1) as i64));
    let offset = if manual {
        cursor
            .and_then(|c| c.strip_prefix("manual:"))
            .and_then(|n| n.parse::<usize>().ok())
            .unwrap_or(0)
    } else {
        0
    };
    if manual {
        param_values.push(Box::new(offset as i64));
    }

    let params_refs: Vec<&dyn rusqlite::types::ToSql> =
        param_values.iter().map(|p| p.as_ref()).collect();

    let mut stmt = conn.prepare(&sql)?;
    let mut books: Vec<Book> = stmt
        .query_map(params_refs.as_slice(), |row| {
            row_to_book(row, read_full_cover(row, full_cover)?)
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let next_cursor = if books.len() > limit {
        books.truncate(limit);
        let last = &books[limit - 1];
        Some(if manual {
            format!("manual:{}", offset + limit)
        } else {
            format!("{}:{}", last.updated_at, last.id)
        })
    } else {
        None
    };

    Ok(BookPage {
        books,
        next_cursor,
        total,
    })
}

/// Shared query helper for the single-book lookup. Same relative-path
/// guarantee as `query_books`.
pub(crate) fn query_book(db: &Db, id: &str) -> AppResult<Book> {
    query_book_with(db, id, false)
}

fn query_book_with(db: &Db, id: &str, full_cover: bool) -> AppResult<Book> {
    query_book_on(&db.reader(), id, full_cover)
}

pub(super) fn query_book_on(
    conn: &rusqlite::Connection,
    id: &str,
    full_cover: bool,
) -> AppResult<Book> {
    let book = conn.query_row(
        &format!(
            "SELECT {BOOK_COLUMNS}{} FROM books WHERE books.id = ?1",
            cover_column(full_cover)
        ),
        params![id],
        |row| row_to_book(row, read_full_cover(row, full_cover)?),
    )?;
    Ok(book)
}

/// The cover BLOB column, selected only for the inline fallback.
fn cover_column(full_cover: bool) -> &'static str {
    if full_cover {
        ", books.cover_data"
    } else {
        ""
    }
}

fn read_full_cover(row: &rusqlite::Row<'_>, full_cover: bool) -> rusqlite::Result<Option<String>> {
    if !full_cover {
        return Ok(None);
    }
    let blob: Option<Vec<u8>> = row.get("cover_data")?;
    Ok(blob
        .filter(|b| !b.is_empty())
        .map(|b| cover_blob_to_data_uri(&b)))
}

/// Lightweight book query for MCP. Never touches the cover BLOB: `has_cover`
/// comes from `cover_path`, like every other listing.
pub(crate) fn query_books_lite(
    db: &Db,
    filter: Option<&str>,
    search: Option<&str>,
    collection_id: Option<&str>,
    limit: usize,
) -> AppResult<Vec<Book>> {
    let conn = db.reader();
    let mut conditions: Vec<String> = Vec::new();
    let mut param_values: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();

    if let Some(collection_id) = collection_id {
        conditions.push(
            "EXISTS (SELECT 1 FROM collection_books cb WHERE cb.book_id = books.id AND cb.collection_id = ?)"
                .to_string(),
        );
        param_values.push(Box::new(collection_id.to_string()));
    }

    if let Some(f) = filter {
        match f {
            "reading" | "finished" | "unread" => {
                conditions.push("status = ?".to_string());
                param_values.push(Box::new(f.to_string()));
            }
            "all" => {}
            genre => {
                conditions.push("genre = ?".to_string());
                param_values.push(Box::new(genre.to_string()));
            }
        }
    }
    if let Some(q) = search {
        if !q.is_empty() {
            conditions.push(
                r"(lantern_lower(title) LIKE ? ESCAPE '\' OR lantern_lower(author) LIKE ? ESCAPE '\')".to_string(),
            );
            let pattern = crate::db::sqlite_contains_pattern(q);
            param_values.push(Box::new(pattern.clone()));
            param_values.push(Box::new(pattern));
        }
    }

    let where_clause = if conditions.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", conditions.join(" AND "))
    };

    let sql = format!(
        "SELECT {BOOK_COLUMNS} FROM books{where_clause} ORDER BY books.updated_at DESC LIMIT ?",
    );
    param_values.push(Box::new(limit as i64));
    let params_refs: Vec<&dyn rusqlite::types::ToSql> =
        param_values.iter().map(|p| p.as_ref()).collect();

    let mut stmt = conn.prepare(&sql)?;
    let books = stmt
        .query_map(params_refs.as_slice(), |row| row_to_book(row, None))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(books)
}

pub(crate) fn query_book_exists(db: &Db, id: &str) -> AppResult<bool> {
    let conn = db.reader();
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM books WHERE id = ?1)",
        params![id],
        |row| row.get(0),
    )
    .map_err(Into::into)
}

/// Read only the fields used by book-group headings in one query. This stays
/// separate from `get_book`, which may schedule indexing and thumbnail work.
pub(crate) fn query_book_heading_metadata(
    db: &Db,
    ids: &[String],
) -> AppResult<Vec<BookHeadingMeta>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = std::iter::repeat_n("?", ids.len())
        .collect::<Vec<_>>()
        .join(", ");
    let sql =
        format!("SELECT id, title, author, cover_path FROM books WHERE id IN ({placeholders})");
    let conn = db.reader();
    let mut statement = conn.prepare(&sql)?;
    let mut rows = statement.query(rusqlite::params_from_iter(ids.iter()))?;
    let local_dir = db.local_data_dir().ok();
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get("id")?;
        let cover_path: Option<String> = row.get("cover_path")?;
        let cover_thumb = local_dir.as_deref().and_then(|dir| {
            cover_path
                .as_deref()
                .filter(|path| thumbs::has_cover(Some(path)))
                .and_then(|path| thumbs::existing(dir, &id, path))
                .map(|path| path.to_string_lossy().into_owned())
        });
        result.push(BookHeadingMeta {
            id,
            title: row.get("title")?,
            author: row.get("author")?,
            cover_thumb,
        });
    }
    Ok(result)
}

#[tauri::command(async)]
pub fn get_books_metadata(ids: Vec<String>, db: State<'_, Db>) -> AppResult<Vec<BookHeadingMeta>> {
    query_book_heading_metadata(&db, &ids)
}

const DEFAULT_PAGE_SIZE: usize = 20;
/// Largest page `list_books` returns.
const MAX_PAGE_SIZE: usize = 500;

/// `full_cover: true` puts each cover back inline as a data URI, the way the
/// shelf used to receive it. It is the fallback should loading thumbnails by
/// address fail on some platform; the shelf does not use it.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)] // Tauri exposes these as separate named command inputs.
pub fn list_books(
    filter: Option<String>,
    search: Option<String>,
    collection_id: Option<String>,
    cursor: Option<String>,
    limit: Option<usize>,
    sort: Option<String>,
    full_cover: Option<bool>,
    db: State<'_, Db>,
    app: AppHandle,
) -> AppResult<BookPage> {
    let page_size = limit.unwrap_or(DEFAULT_PAGE_SIZE);
    let page = list_books_page(
        &db,
        filter.as_deref(),
        search.as_deref(),
        collection_id.as_deref(),
        cursor.as_deref(),
        page_size,
        sort.as_deref() == Some("manual"),
        full_cover.unwrap_or(false),
        Some(&app),
    )?;
    Ok(page)
}

/// `list_books` without the webview boundary: one page, with thumbnail
/// addresses attached and paths resolved. Books whose thumbnail is missing
/// get one generated in the background when an `AppHandle` is given.
#[allow(clippy::too_many_arguments)]
pub(crate) fn list_books_page(
    db: &Db,
    filter: Option<&str>,
    search: Option<&str>,
    collection_id: Option<&str>,
    cursor: Option<&str>,
    limit: usize,
    manual: bool,
    full_cover: bool,
    app: Option<&AppHandle>,
) -> AppResult<BookPage> {
    let mut page = query_books_sorted(
        db,
        filter,
        search,
        collection_id,
        cursor,
        limit,
        manual,
        full_cover,
    )?;
    let missing = thumbs::attach(&mut page.books, db);
    if let Some(app) = app {
        thumbs::schedule_backfill(app, missing);
    }
    resolve_listed_books(&mut page.books, db, app);
    Ok(page)
}

/// Resolve each listed book's paths. One book whose stored path can't be
/// resolved is marked `file_missing` rather than failing the whole library,
/// so it still shows up — and can be removed.
pub(super) fn resolve_listed_books(books: &mut [Book], db: &Db, app: Option<&AppHandle>) {
    let ids: Vec<_> = books
        .iter()
        .filter(|b| is_pdf_source(b))
        .map(|b| b.id.as_str())
        .collect();
    // On a malformed asset row retry individually, isolating the affected book.
    let listed = if ids.is_empty() {
        None
    } else {
        assets::listed_assets(&db.reader(), &ids)
            .inspect_err(|error| {
                log::warn!("library: falling back to individual PDF lookups: {error}");
            })
            .ok()
    };
    for book in books {
        if let Err(error) = resolve_paths(
            book,
            db,
            app,
            crate::sync::SYNC_REPAIR_ENABLED,
            listed.as_ref(),
        ) {
            log::warn!(
                "library: book {} has a file path that can't be resolved: {error}",
                book.id
            );
            book.file_missing = true;
        }
    }
}

pub(crate) fn move_book_in_manual_order(
    db: &Db,
    book_id: &str,
    target_id: &str,
    after: bool,
    from_recent: bool,
) -> AppResult<()> {
    if book_id == target_id {
        return Ok(());
    }
    let mut conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
    let tx = conn.transaction()?;
    // Each row carries its stored position (NULL when the book has none), so
    // only the rows whose position actually changes get written: a move
    // shifts the books between the two spots, not the whole library.
    let select_order = if from_recent {
        "SELECT books.id, mo.position FROM books
         LEFT JOIN book_manual_order mo ON mo.book_id = books.id
         ORDER BY books.updated_at DESC, books.id ASC"
    } else {
        "SELECT books.id, mo.position FROM books
         LEFT JOIN book_manual_order mo ON mo.book_id = books.id
         ORDER BY mo.position IS NULL, mo.position ASC, books.updated_at DESC, books.id ASC"
    };
    let mut rows: Vec<(String, Option<i64>)> = tx
        .prepare(select_order)?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let from = rows
        .iter()
        .position(|(id, _)| id == book_id)
        .ok_or_else(|| AppError::Other("Book to move was not found".into()))?;
    let moved = rows.remove(from);
    let target = rows
        .iter()
        .position(|(id, _)| id == target_id)
        .ok_or_else(|| AppError::Other("Target book was not found".into()))?;
    rows.insert(target + usize::from(after), moved);
    {
        let mut upsert = tx.prepare(
            "INSERT INTO book_manual_order (book_id, position) VALUES (?1, ?2)
             ON CONFLICT(book_id) DO UPDATE SET position = excluded.position",
        )?;
        for (position, (id, stored)) in rows.iter().enumerate() {
            let position = position as i64;
            if *stored != Some(position) {
                upsert.execute(params![id, position])?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

#[tauri::command]
pub fn move_book(
    book_id: String,
    target_id: String,
    after: bool,
    from_recent: bool,
    db: State<'_, Db>,
) -> AppResult<()> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    crate::sync::validation::validate_entity_id(&target_id)?;
    move_book_in_manual_order(&db, &book_id, &target_id, after, from_recent)
}

#[tauri::command(async)]
pub fn get_book_counts(db: State<'_, Db>) -> AppResult<BookCounts> {
    let conn = db.reader();
    let all: usize = conn.query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))?;
    let reading: usize = conn.query_row(
        "SELECT COUNT(*) FROM books WHERE status = 'reading'",
        [],
        |r| r.get(0),
    )?;
    let finished: usize = conn.query_row(
        "SELECT COUNT(*) FROM books WHERE status = 'finished'",
        [],
        |r| r.get(0),
    )?;
    Ok(BookCounts {
        all,
        reading,
        finished,
    })
}

/// Books synced from another device arrive without running the local import
/// pipeline, so `book_index_state` starts out `missing`. Queue zero-token local
/// chunking the moment the file is actually available on disk and opened.
fn schedule_index_if_missing(db: &Db, app: &AppHandle, book_id: &str) {
    if matches!(
        crate::ai::grounding::index::index_status(db, book_id),
        Ok(crate::ai::grounding::IndexStatus::Missing)
    ) {
        crate::ai::grounding::index::schedule_index(
            app.clone(),
            book_id.to_string(),
            crate::background_jobs::Priority::Batch,
        );
    }
}

#[tauri::command(async)]
pub fn get_book(
    id: String,
    full_cover: Option<bool>,
    db: State<'_, Db>,
    app: AppHandle,
) -> AppResult<Book> {
    let mut book = query_book_with(&db, &id, full_cover.unwrap_or(false))?;
    let missing = thumbs::attach(std::slice::from_mut(&mut book), &db);
    thumbs::schedule_backfill(&app, missing);
    resolve_book_paths(&mut book, &db, Some(&app))?;
    if book.available {
        schedule_index_if_missing(&db, &app, &book.id);
    }
    Ok(book)
}

/// Check a book's local file state and trigger iCloud download only for an
/// actual evicted placeholder. A missing local file is not an iCloud retry.
///
/// The probe runs against the path the reader will actually open — a converted
/// book reads its local artifact and a PDF reads its active OCR asset — so this
/// stays in agreement with the `available` flag `resolve_book_paths` computes.
/// Probing the row's raw `file_path` would diagnose a different file than the
/// one that failed to open.
///
/// On cellular with no remembered "allow" (D-016) it refuses with
/// `BOOK_DOWNLOAD_NEEDS_CELLULAR_CONSENT` instead of asking iCloud, so the
/// reader's poll can put the question on screen first.
#[tauri::command(async)]
pub fn check_book_available(
    id: String,
    db: State<'_, Db>,
    app: AppHandle,
) -> AppResult<BookAvailability> {
    probe_book_availability(&db, &id, Some(&app), Probe::Stat)
}

#[derive(Serialize)]
pub struct Diagnosis {
    #[serde(flatten)]
    availability: BookAvailability,
    #[serde(skip_serializing_if = "Option::is_none")]
    keep_watching: Option<bool>,
}

/// Diagnose a book whose file failed to open, once, at the point of failure,
/// and — on the phone's ordinary path — start fetching it back.
///
/// Deliberately a separate command from `check_book_available`: that one runs
/// in a two-second poll and must stay a `stat`, while this one does real I/O.
/// Running the deep probe on a schedule is what makes it expensive; running it
/// after something has already gone wrong costs one probe per real failure.
///
/// `request_id` is what turns the diagnosis into a download the reader can
/// watch (D-013). Pass one and an evicted book is fetched with progress on
/// `book-download-<request_id>`; omit it — as the background callers do — and
/// the placeholder is still nudged, just silently. It is optional rather than
/// required because not every caller is a reader waiting on a screen.
#[tauri::command(async)]
pub fn diagnose_book_file(
    id: String,
    request_id: Option<String>,
    db: State<'_, Db>,
    app: AppHandle,
) -> AppResult<Diagnosis> {
    let availability =
        probe_book_availability_watched(&db, &id, Some(&app), Probe::Read, request_id.as_deref())?;
    Ok(Diagnosis {
        keep_watching: (crate::sync::SYNC_REPAIR_ENABLED
            && request_id.is_some()
            && availability.status == STATUS_ON_DRIVE)
            .then_some(true),
        availability,
    })
}

/// `BookAvailability::status` for a book on the cloud drive and on its way
/// down (package 10). The frontend waits, as for an iCloud placeholder.
pub const STATUS_ON_DRIVE: &str = "cloud_drive";
/// The last fetch from the drive failed (offline, the server); the reader
/// offers to try again, which starts another.
pub const STATUS_DRIVE_FAILED: &str = "cloud_drive_failed";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Probe {
    /// Ask the filesystem whether the name resolves. Cheap enough to poll.
    Stat,
    /// Ask whether the bytes can actually be read. Only at a failure point.
    Read,
}

pub(super) fn probe_book_availability(
    db: &Db,
    id: &str,
    app: Option<&AppHandle>,
    probe: Probe,
) -> AppResult<BookAvailability> {
    probe_book_availability_watched(db, id, app, probe, None)
}

/// The probe, plus the option of staying with an evicted book until it lands.
///
/// `watch` carries the frontend's request id when a reader is waiting on this
/// book. Without one the placeholder is nudged and forgotten, which is all a
/// background caller can use; with one the download is followed to completion
/// and reported on its own event channel (D-013), so an evicted book opens
/// instead of surfacing "cannot open".
///
/// The watch is started against the same resolved path the probe just judged,
/// never the row's raw `file_path`: fetching one file while the reader waits on
/// another would report a success nobody can act on.
pub(super) fn probe_book_availability_watched(
    db: &Db,
    id: &str,
    app: Option<&AppHandle>,
    probe: Probe,
    watch: Option<&str>,
) -> AppResult<BookAvailability> {
    probe_with_cache(db, id, app, probe, watch, crate::sync::SYNC_REPAIR_ENABLED)
}

pub(super) fn probe_with_cache(
    db: &Db,
    id: &str,
    app: Option<&AppHandle>,
    probe: Probe,
    watch: Option<&str>,
    keyed: bool,
) -> AppResult<BookAvailability> {
    probe_delivery(
        db,
        id,
        (app, watch),
        probe,
        keyed,
        |path| {
            let app = app?;
            let rel = crate::commands::remote_sync::drive_rel_for(app, path)?;
            Some(crate::commands::remote_sync::fetch_book_for_reader(
                app, id, rel, watch,
            ))
        },
        |render| {
            if let Some(app) = app {
                schedule_preparation(app, id, render);
            }
        },
    )
}

pub(super) fn schedule_preparation<R: tauri::Runtime>(app: &AppHandle<R>, id: &str, render: &str) {
    if render == "text" {
        super::schedule_text_book_preparation(app.clone(), id.into());
    } else {
        schedule_book_conversion(app.clone(), id.into());
    }
}

#[cfg(test)]
pub(crate) struct RepairMode;

impl Book {
    pub(crate) fn repair_enabled<R: tauri::Runtime>(_app: &AppHandle<R>) -> bool {
        #[cfg(test)]
        if _app.try_state::<RepairMode>().is_some() {
            return true;
        }
        crate::sync::SYNC_REPAIR_ENABLED
    }

    pub(crate) fn after_drive_delivery<R: tauri::Runtime>(
        app: &AppHandle<R>,
        db: &Db,
        id: &str,
        relative: &str,
        seen: Observed,
    ) -> AppResult<Delivery> {
        let Some(mut expected) = book_source::load(&db.reader(), id)? else {
            return Ok(Delivery::Failed);
        };
        if seen.source.file_path != relative
            || (seen != expected
                && !source_hash_backfill::verified_completion(db, &seen, &expected)?)
        {
            return Ok(Delivery::Failed);
        }
        let probe = || {
            probe_delivery(
                db,
                id,
                (None, None),
                Probe::Read,
                true,
                |_| None,
                |render| schedule_preparation(app, id, render),
            )
        };
        let mut result = probe()?;
        let Some(current) = book_source::load(&db.reader(), id)? else {
            return Ok(Delivery::Failed);
        };
        if current.source.source_sha256.is_none()
            || (current != expected
                && !source_hash_backfill::verified_completion(db, &expected, &current)?)
        {
            return Ok(Delivery::Failed);
        }
        expected = current;
        if result.status == "converting" {
            // Wait on SQL state only. Rehash and resolve the artifact once after preparation.
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
            loop {
                if std::time::Instant::now() >= deadline
                    || book_source::load(&db.reader(), id)?.as_ref() != Some(&expected)
                {
                    return Ok(Delivery::Failed);
                }
                match query_book(db, id)?.preparation_state.as_str() {
                    "pending" | "preparing" => {
                        std::thread::sleep(std::time::Duration::from_millis(100))
                    }
                    "ready" => break,
                    _ => return Ok(Delivery::Failed),
                }
            }
            result = probe()?;
        }
        let book = query_book(db, id)?;
        if book_source::load(&db.reader(), id)?.as_ref() != Some(&expected) {
            return Ok(Delivery::Failed);
        }
        Ok(if result.available && book.preparation_state == "ready" {
            Delivery::Verified
        } else {
            Delivery::Failed
        })
    }
}

#[cfg(test)]
thread_local! {
    pub(super) static RETRY_BARRIER: std::cell::RefCell<Option<std::sync::Arc<std::sync::Barrier>>> = const { std::cell::RefCell::new(None) };
}

fn retry_missing_source(db: &Db, book: &mut Book, observed: &Observed) -> AppResult<bool> {
    #[cfg(test)]
    if let Some(barrier) = RETRY_BARRIER.take() {
        barrier.wait();
    }
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    if book_source::load(&conn, &book.id)?.as_ref() != Some(observed) {
        return Ok(false);
    }
    let changed = conn.execute(
        "UPDATE books SET preparation_state='pending', preparation_error=NULL
         WHERE id=?1 AND preparation_state='failed' AND preparation_error=?2",
        params![book.id, book.preparation_error],
    )?;
    if changed == 1 {
        book.preparation_state = "pending".into();
        book.preparation_error = None;
        return Ok(true);
    }
    let current = query_book_on(&conn, &book.id, false)?;
    if book_source::load(&conn, &book.id)?.as_ref() != Some(observed)
        || !matches!(
            current.preparation_state.as_str(),
            "pending" | "preparing" | "ready"
        )
    {
        return Ok(false);
    }
    book.preparation_state = current.preparation_state;
    book.preparation_error = current.preparation_error;
    Ok(true)
}

pub(super) fn probe_delivery(
    db: &Db,
    id: &str,
    (app, watch): (Option<&AppHandle>, Option<&str>),
    probe: Probe,
    keyed: bool,
    fetch: impl FnOnce(&Path) -> Option<crate::commands::remote_sync::DriveFetch>,
    schedule: impl Fn(&str),
) -> AppResult<BookAvailability> {
    let unavailable = || BookAvailability {
        status: icloud::FileAvailability::Missing.as_str().into(),
        available: false,
    };
    let mut book = query_book(db, id)?;
    let retry = if keyed && import::preparation_stopped_for_a_missing_file(&book) {
        let Some(seen) = book_source::load(&db.reader(), id)? else {
            return Ok(unavailable());
        };
        if seen.source.file_path != book.file_path
            || seen.source.source_file_path != book.file_path
            || seen.source.source_sha256 != book.source_sha256
        {
            return Ok(unavailable());
        }
        Some(seen)
    } else {
        None
    };
    // Only the download probe may use an unverified path. Direct opens,
    // including the OCR and converted cache paths, stay closed.
    let (abs_path, observed) = if keyed && source_identity_unavailable(db, id)? {
        let Some(seen) = crate::sync::merge::book_source::load(&db.reader(), id)? else {
            return Ok(unavailable());
        };
        if !matches!(seen.quality.as_str(), "legacy" | "provisional")
            || seen.source.source_sha256.is_some()
            || seen.source.validate_replacement().is_err()
        {
            return Ok(unavailable());
        }
        (db.resolve_path(&seen.source.file_path)?, Some(seen))
    } else {
        resolve_paths_with_cache(&mut book, db, app, keyed)?;
        (PathBuf::from(&book.file_path), None)
    };
    let availability = match probe {
        Probe::Stat if !keyed => icloud::file_availability(&abs_path),
        _ => icloud::file_readability(&abs_path),
    };
    // A phone on the cloud drive keeps books there until one is opened
    // (package 10). Not here yet and the drive would have it: fetch it, with
    // progress on the reader's channel when one is watching. The reader
    // keeps polling while the status is not `missing`.
    if availability == icloud::FileAvailability::Missing {
        if let Some(result) = fetch(&abs_path) {
            use crate::commands::remote_sync::DriveFetch;
            let status = match result {
                DriveFetch::Fetching => STATUS_ON_DRIVE,
                DriveFetch::NotOnDrive => icloud::FileAvailability::Missing.as_str(),
                DriveFetch::Failed => STATUS_DRIVE_FAILED,
            };
            return Ok(BookAvailability {
                status: status.to_string(),
                available: false,
            });
        }
    }
    if availability == icloud::FileAvailability::ICloudPlaceholder {
        // D-016: on cellular, a book download asks first and the answer is
        // remembered. Both arms below ask iCloud for the bytes, so the gate
        // runs before either — a refusal after would be theatre. That includes
        // the unwatched nudge: the reader's availability poll goes through it
        // on every ordinary open of a book that is not on the device yet.
        icloud::cellular::enforce(db)?;
        match (watch, app) {
            (Some(request_id), Some(app)) => {
                icloud::download::start_watch(app, id, abs_path.clone(), request_id)?
            }
            // No reader is watching, so the request is all that can be made.
            _ => icloud::trigger_download_file(&abs_path),
        }
    }
    let available = availability == icloud::FileAvailability::Available;
    if available && keyed {
        if let Some(seen) = observed {
            if !source_hash_backfill::repair_observed(db, id, seen)? {
                return Ok(unavailable());
            }
            book = query_book(db, id)?;
            if db.resolve_path(&book.file_path)? != abs_path || source_identity_unavailable(db, id)?
            {
                return Ok(unavailable());
            }
            resolve_paths_with_cache(&mut book, db, app, keyed)?;
        }
        let converted =
            is_conversion_book(book.render_format.as_deref(), book.source_format.as_deref());
        if converted
            && book.preparation_state != "ready"
            && (book.source_sha256.is_none() || source_sha256(&abs_path).ok() != book.source_sha256)
        {
            return Ok(unavailable());
        }
        if let Some(ref seen) = retry {
            if (!converted && !book.available) || !retry_missing_source(db, &mut book, seen)? {
                return Ok(unavailable());
            }
        }
        if converted && retry.is_some() && book.preparation_state == "ready" {
            book = query_book(db, id)?;
            resolve_paths_with_cache(&mut book, db, app, keyed)?;
            if !book.available {
                return Ok(unavailable());
            }
        }
        if !converted {
            if !book.available {
                return Ok(unavailable());
            }
            if book.render_format.as_deref() == Some("text") {
                if book.preparation_state == "pending" {
                    schedule("text");
                }
                if book.preparation_state != "ready" {
                    return Ok(BookAvailability {
                        status: if book.preparation_state == "failed" {
                            "conversion_failed"
                        } else {
                            "converting"
                        }
                        .into(),
                        available: false,
                    });
                }
            }
        }
    }
    if available
        && keyed
        && book.preparation_state != "ready"
        && is_conversion_book(book.render_format.as_deref(), book.source_format.as_deref())
    {
        if book.preparation_state == "pending" {
            schedule("epub");
        }
        return Ok(BookAvailability {
            status: if book.preparation_state == "failed" {
                "conversion_failed"
            } else {
                "converting"
            }
            .into(),
            available: false,
        });
    }
    if available {
        if let Some(app) = app {
            schedule_index_if_missing(db, app, id);
        }
    }
    Ok(BookAvailability {
        status: availability.as_str().to_string(),
        available,
    })
}

#[cfg(test)]
mod paging_tests {
    use super::*;

    fn assert_manual_pages(db: &Db, collection: Option<&str>, full_cover: bool) {
        let scope = if collection.is_some() {
            "INNER JOIN collection_books cb ON cb.book_id = books.id"
        } else {
            ""
        };
        let filter = if collection.is_some() {
            "WHERE cb.collection_id = 'c' AND books.status = 'reading'
             AND lantern_lower(books.title) LIKE '%book%'"
        } else {
            ""
        };
        let old_sql = format!(
            "SELECT {BOOK_COLUMNS}{} FROM books {scope}
             LEFT JOIN book_manual_order mo ON mo.book_id = books.id {filter}
             ORDER BY mo.position IS NULL, mo.position ASC, books.updated_at DESC, books.id ASC",
            cover_column(full_cover)
        );
        let expected: Vec<Book> = db
            .reader()
            .prepare(&old_sql)
            .unwrap()
            .query_map([], |row| {
                row_to_book(row, read_full_cover(row, full_cover)?)
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();

        let mut cursor = None;
        for (index, rows) in expected.chunks(2).enumerate() {
            let page = query_books_sorted(
                db,
                collection.map(|_| "reading"),
                collection.map(|_| "Book"),
                collection,
                cursor.as_deref(),
                2,
                true,
                full_cover,
            )
            .unwrap();
            assert_eq!(page.total, expected.len());
            assert_eq!(
                serde_json::to_value(&page.books).unwrap(),
                serde_json::to_value(rows).unwrap()
            );
            let end = (index + 1) * 2;
            assert_eq!(
                page.next_cursor,
                (end < expected.len()).then(|| format!("manual:{end}"))
            );
            cursor = page.next_cursor;
        }
    }

    #[test]
    fn manual_pages_match_wide_sort_before_and_after_moves() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::init(dir.path()).unwrap();
        db.conn.lock().unwrap().execute_batch(
            "WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<8)
             INSERT INTO books (id,title,author,file_path,format,status,progress,created_at,updated_at,cover_data)
             SELECT 'b'||n,'Book '||n,'Author','books/test.epub','epub',
                    CASE WHEN n=4 THEN 'finished' ELSE 'reading' END,0,1,n/3,CAST(n AS BLOB) FROM seq;
             INSERT INTO collections (id,name,sort_order,created_at,updated_at,updated_by_device)
             VALUES ('c','Shelf',0,1,1,'dev');
             INSERT INTO collection_books (collection_id,book_id,created_at,updated_at,updated_by_device)
             SELECT 'c',id,1,1,'dev' FROM books WHERE id NOT IN ('b1','b6');
             INSERT INTO book_manual_order VALUES ('b0',7),('b2',7),('b5',1);"
        ).unwrap();
        let check = || {
            assert_manual_pages(&db, None, false);
            assert_manual_pages(&db, Some("c"), true);
        };
        check();
        move_book_in_manual_order(&db, "b8", "b5", false, false).unwrap();
        check();
        move_book_in_manual_order(&db, "b7", "b0", true, true).unwrap();
        check();
    }

    #[test]
    fn batch_pdf_listing_matches_individual_resolution() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::init(dir.path()).unwrap();
        fs::create_dir_all(dir.path().join("books")).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO books (id,title,author,file_path,format,source_format,source_sha256,status,progress,created_at,updated_at)
                 VALUES ('a','A','','books/a.pdf','pdf','PDF','hash','reading',0,1,1),
                        ('b','B','','books/b.pdf','pdf',NULL,'hash','reading',0,1,1),
                        ('c','C','','books/c.pdf','pdf',NULL,NULL,'reading',0,1,1),
                        ('d','D','','books/d.epub','epub',NULL,NULL,'reading',0,1,1),
                        ('e','E','','../bad.pdf','pdf',NULL,NULL,'reading',0,1,1);"
            ).unwrap();
            for (book, id, ts, hash, availability) in [
                ("a", "tie-a", 2, "hash", "available_verified"),
                ("a", "tie-z", 2, "hash", "available_verified"),
                ("a", "wrong-size", 3, "hash", "available_verified"),
                ("a", "remote", 4, "hash", "remote_only"),
                ("a", "missing", 5, "hash", "available_verified"),
                ("a", "replaced", 6, "old", "available_verified"),
                ("b", "other", 1, "hash", "available_verified"),
            ] {
                let path = assets::expected_relative_path(book, id);
                let file = dir.path().join(&path);
                fs::write(&file, if id == "wrong-size" { "bad" } else { "data" }).unwrap();
                let content = source_sha256(&file).unwrap();
                if id == "missing" {
                    fs::remove_file(&file).unwrap();
                }
                conn.execute(
                    "INSERT INTO book_assets (id,book_id,relative_path,content_sha256,byte_size,
                        source_sha256,pipeline,language_profile,page_count,created_at,updated_at,updated_by_device)
                     VALUES (?1,?2,?3,?6,4,?4,'ocrmypdf','eng',1,1,?5,'dev')",
                    params![id, book, path, hash, ts, content],
                ).unwrap();
                assets::set_local_state(&conn, id, availability, Some(1), None, 1).unwrap();
            }
        }
        let grouped = assets::listed_assets(&db.reader(), &["a", "b", "c"]).unwrap();
        assert_eq!(grouped["a"].len(), 6);
        assert_eq!(grouped["b"].len(), 1);
        assert!(!grouped.contains_key("c"));
        let mut expected = query_books_sorted(&db, None, None, None, None, 20, false, false)
            .unwrap()
            .books;
        let mut actual = expected.clone();
        for book in &mut expected {
            if resolve_book_paths(book, &db, None).is_err() {
                book.file_missing = true;
            }
        }
        resolve_listed_books(&mut actual, &db, None);
        assert!(actual[0].file_path.ends_with("a.ocr.tie-z.pdf"));
        assert!(actual[1].file_path.ends_with("b.ocr.other.pdf"));
        assert!(actual[4].file_missing);
        assert_eq!(
            serde_json::to_value(actual).unwrap(),
            serde_json::to_value(expected).unwrap()
        );
    }
}
