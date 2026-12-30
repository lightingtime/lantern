use super::*;
use crate::ai::grounding::extract::EPUB_DRM_PROTECTED;
use quick_xml::events::Event as XmlEvent;

const MAX_CONTAINER_XML_BYTES: u64 = 256 * 1024;
const ENCODING_SAMPLE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ZipMimetype {
    Epub,
    Other,
    Missing,
}

fn inspect_zip_mimetype<R: Read + std::io::Seek>(archive: &mut ZipArchive<R>) -> ZipMimetype {
    let entry_name = if archive.by_name("mimetype").is_ok() {
        Some("mimetype".to_string())
    } else {
        archive
            .file_names()
            .filter_map(Result::ok)
            .find(|name| name.eq_ignore_ascii_case("mimetype"))
            .map(|name| name.into_owned())
    };
    let Some(entry_name) = entry_name else {
        return ZipMimetype::Missing;
    };
    let Ok(entry) = archive.by_name(&entry_name) else {
        return ZipMimetype::Missing;
    };
    let mut bytes = Vec::new();
    let _ = entry.take(256).read_to_end(&mut bytes);
    let content = String::from_utf8_lossy(&bytes);
    let trimmed = content.trim();
    if trimmed.is_empty() {
        ZipMimetype::Missing
    } else if trimmed.eq_ignore_ascii_case("application/epub+zip") {
        ZipMimetype::Epub
    } else {
        ZipMimetype::Other
    }
}

fn find_container_xml_entry<R: Read + std::io::Seek>(archive: &mut ZipArchive<R>) -> Option<String> {
    if archive.by_name("META-INF/container.xml").is_ok() {
        return Some("META-INF/container.xml".to_string());
    }
    archive
        .file_names()
        .filter_map(Result::ok)
        .find(|name| name.eq_ignore_ascii_case("META-INF/container.xml"))
        .map(|name| name.into_owned())
}

fn container_xml_opf_paths(xml_bytes: &[u8]) -> Vec<String> {
    let xml = String::from_utf8_lossy(xml_bytes);
    let mut reader = quick_xml::Reader::from_str(&xml);
    let mut paths = Vec::new();
    loop {
        match reader.read_event() {
            Ok(XmlEvent::Start(tag)) | Ok(XmlEvent::Empty(tag)) => {
                if tag.local_name().as_ref() == b"rootfile" {
                    for attr in tag.attributes().flatten() {
                        if attr.key.local_name().as_ref() == b"full-path" {
                            if let Ok(value) = attr.normalized_value(quick_xml::XmlVersion::default()) {
                                let normalized = value.trim().trim_start_matches('/');
                                if normalized.to_ascii_lowercase().ends_with(".opf") {
                                    paths.push(normalized.to_string());
                                }
                            }
                        }
                    }
                }
            }
            Ok(XmlEvent::Eof) | Err(_) => break,
            _ => {}
        }
    }
    paths
}

fn archive_has_valid_container_opf<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    container_entry: &str,
) -> bool {
    let Ok(entry) = archive.by_name(container_entry) else {
        return false;
    };
    let mut bytes = Vec::new();
    let _ = entry.take(MAX_CONTAINER_XML_BYTES).read_to_end(&mut bytes);
    let opf_paths = container_xml_opf_paths(&bytes);
    if opf_paths.is_empty() {
        return false;
    }
    let entry_names: Vec<String> = archive
        .file_names()
        .filter_map(Result::ok)
        .map(|name| name.trim_start_matches('/').to_string())
        .collect();
    opf_paths.iter().any(|opf| {
        let decoded = percent_encoding::percent_decode_str(opf).decode_utf8_lossy();
        entry_names
            .iter()
            .any(|name| name == opf || name == decoded.as_ref())
    })
}

fn is_common_unicode_punct(c: char) -> bool {
    matches!(
        c,
        '\u{2000}'..='\u{206F}'
            | '\u{3000}'..='\u{303F}'
            | '\u{FF01}'..='\u{FF60}'
            | '\u{FFE0}'..='\u{FFE6}'
            | '\u{00A0}'..='\u{00BF}'
            | '\u{2500}'..='\u{257F}'
    )
}

fn is_cjk_common(c: char) -> bool {
    matches!(
        c,
        '\u{4E00}'..='\u{9FFF}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{3040}'..='\u{30FF}'
            | '\u{AC00}'..='\u{D7AF}'
            | '\u{3000}'..='\u{303F}'
            | '\u{FF01}'..='\u{FF60}'
    )
}

fn is_allowed_control(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\t' | '\x0C')
}

fn is_utf16_high_surrogate(b0: u8, b1: u8, encoding: &'static encoding_rs::Encoding) -> bool {
    let unit = if encoding == encoding_rs::UTF_16LE {
        u16::from_le_bytes([b0, b1])
    } else {
        u16::from_be_bytes([b0, b1])
    };
    (0xD800..=0xDBFF).contains(&unit)
}

fn score_utf16_candidate(
    slice: &[u8],
    encoding: &'static encoding_rs::Encoding,
    is_prefix: bool,
) -> Option<i64> {
    let mut end = slice.len();
    if is_prefix && end >= 4 && is_utf16_high_surrogate(slice[end - 2], slice[end - 1], encoding) {
        end -= 2;
    }
    let (text, had_errors) = encoding.decode_without_bom_handling(&slice[..end]);
    if had_errors {
        return None;
    }

    let mut total = 0_usize;
    let mut ascii_text = 0_usize;
    let mut cjk_common = 0_usize;
    let mut other_readable = 0_usize;
    let mut letters_and_digits = 0_usize;
    let mut whitespace = 0_usize;
    let mut low_zero_non_ascii = 0_usize;

    for c in text.chars() {
        if c == '\0'
            || (c.is_control() && !is_allowed_control(c))
            || ('\u{E000}'..='\u{F8FF}').contains(&c)
            || ('\u{FFF0}'..='\u{FFFF}').contains(&c)
        {
            return None;
        }
        total += 1;
        if c.is_whitespace() {
            whitespace += 1;
        }
        if c.is_alphabetic() || c.is_numeric() {
            letters_and_digits += 1;
        }
        if (c as u32) >= 0x0100 && (c as u32 & 0xFF) == 0 {
            low_zero_non_ascii += 1;
        }
        if matches!(c, ' '..='~') || is_allowed_control(c) {
            ascii_text += 1;
        } else if is_cjk_common(c) {
            cjk_common += 1;
        } else if c.is_alphabetic()
            || c.is_numeric()
            || c.is_whitespace()
            || is_common_unicode_punct(c)
        {
            other_readable += 1;
        }
    }

    if total == 0 {
        return None;
    }
    let readable = ascii_text + cjk_common + other_readable;
    if readable * 100 < total * 92 {
        return None;
    }
    // ASCII text read in the wrong UTF-16 endianness turns every ASCII byte
    // into a non-ASCII code point whose low byte is 0x00 (e.g. 0x4800).
    if low_zero_non_ascii * 100 >= total * 25 {
        return None;
    }
    if total >= 8 && (letters_and_digits + whitespace) * 100 < total * 50 {
        return None;
    }

    Some(
        (ascii_text as i64) * 3
            + (cjk_common as i64) * 3
            + (other_readable as i64)
            + (whitespace as i64) * 2
            - (low_zero_non_ascii as i64) * 4,
    )
}

/// Detect BOM-less UTF-16 LE/BE text from NUL byte-pair structure while
/// rejecting binary files (PNG, PDF, ELF, random bytes, UTF-32, etc.).
fn detect_utf16_without_bom(
    sample: &[u8],
    file_len_is_even: bool,
    is_prefix: bool,
) -> Option<&'static encoding_rs::Encoding> {
    if !file_len_is_even || sample.len() < 4 {
        return None;
    }
    let even_len = sample.len().min(8 * 1024) & !1;
    let slice = &sample[..even_len];
    if !slice.contains(&0) {
        return None;
    }
    // Real UTF-16 text never encodes U+0000; consecutive zero bytes quickly
    // reject PNG, ELF, Mach-O, PE, UTF-32, and zero-padded binary headers.
    if slice.as_chunks::<2>().0.contains(&[0, 0]) {
        return None;
    }

    let le = score_utf16_candidate(slice, encoding_rs::UTF_16LE, is_prefix);
    let be = score_utf16_candidate(slice, encoding_rs::UTF_16BE, is_prefix);
    match (le, be) {
        (Some(_), None) => Some(encoding_rs::UTF_16LE),
        (None, Some(_)) => Some(encoding_rs::UTF_16BE),
        (Some(le_score), Some(be_score)) if le_score > be_score => Some(encoding_rs::UTF_16LE),
        (Some(le_score), Some(be_score)) if be_score > le_score => Some(encoding_rs::UTF_16BE),
        _ => None,
    }
}

#[derive(Default)]
struct TextQuality {
    total: usize,
    replacements: usize,
    nul_chars: usize,
    bad_controls: usize,
    pua_chars: usize,
    cjk_common: usize,
    kana_or_hangul: usize,
    ascii_text: usize,
    letters_and_digits: usize,
    readable: usize,
    non_ascii_valid: usize,
    latin1_suspicious: usize,
}

impl TextQuality {
    fn analyze(text: &str) -> Self {
        let mut stats = Self::default();
        for c in text.chars() {
            stats.total += 1;
            if c == '\u{FFFD}' {
                stats.replacements += 1;
                continue;
            }
            if c == '\0' {
                stats.nul_chars += 1;
                stats.bad_controls += 1;
                continue;
            }
            if c.is_control() && !is_allowed_control(c) {
                stats.bad_controls += 1;
                continue;
            }
            if ('\u{E000}'..='\u{F8FF}').contains(&c) {
                stats.pua_chars += 1;
                continue;
            }
            if (c as u32) >= 0x80 {
                stats.non_ascii_valid += 1;
            }
            if matches!(c, '\u{00A0}'..='\u{00BF}' | '\u{00D7}' | '\u{00F7}') {
                stats.latin1_suspicious += 1;
            }
            if c.is_alphabetic() || c.is_numeric() {
                stats.letters_and_digits += 1;
            }
            if matches!(c, ' '..='~') || is_allowed_control(c) {
                stats.ascii_text += 1;
                stats.readable += 1;
            } else if is_cjk_common(c) {
                stats.cjk_common += 1;
                if matches!(c, '\u{3040}'..='\u{30FF}' | '\u{AC00}'..='\u{D7AF}') {
                    stats.kana_or_hangul += 1;
                }
                stats.readable += 1;
            } else if c.is_alphabetic()
                || c.is_numeric()
                || c.is_whitespace()
                || is_common_unicode_punct(c)
            {
                stats.readable += 1;
            }
        }
        stats
    }

    fn is_acceptable_text(&self, encoding: &'static encoding_rs::Encoding) -> bool {
        if self.total == 0 || self.nul_chars > 0 {
            return false;
        }
        // Strictly under 0.5% replacement characters for lossy tolerance.
        if self.replacements * 200 >= self.total {
            return false;
        }
        if self.bad_controls * 500 >= self.total {
            return false;
        }
        if self.pua_chars * 100 >= self.total {
            return false;
        }
        if self.readable * 100 < self.total * 90 {
            return false;
        }
        if self.total >= 16 && self.letters_and_digits * 100 < self.total * 45 {
            return false;
        }
        // Genuine Western single-byte text is predominantly ASCII; high-bit
        // CJK or random binary decoded as Windows-1252 is mostly >= 0x80.
        if encoding == encoding_rs::WINDOWS_1252
            && self.total >= 16
            && self.ascii_text * 100 < self.total * 60
        {
            return false;
        }
        true
    }

    fn score(&self, encoding: &'static encoding_rs::Encoding, guessed: &'static encoding_rs::Encoding) -> i64 {
        (self.cjk_common as i64) * 4
            + (self.kana_or_hangul as i64) * 6
            + (self.ascii_text as i64) * 3
            + (self.letters_and_digits as i64) * 2
            - (self.replacements as i64) * 500
            - (self.pua_chars as i64) * 50
            - (self.bad_controls as i64) * 200
            - (self.latin1_suspicious as i64) * 4
            + if encoding == guessed { 10 } else { 0 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ImportFormat {
    Epub,
    Pdf,
    Txt,
    Markdown,
    Html,
    Mobi,
    Fb2,
    Fbz,
    Cbz,
}

impl ImportFormat {
    pub(super) fn source_name(self) -> &'static str {
        match self {
            Self::Epub => "epub",
            Self::Pdf => "pdf",
            Self::Txt => "txt",
            Self::Markdown => "markdown",
            Self::Html => "html",
            Self::Mobi => "mobi",
            Self::Fb2 => "fb2",
            Self::Fbz => "fbz",
            Self::Cbz => "cbz",
        }
    }

    pub(super) fn native_extension(self, path: &Path) -> Option<String> {
        match self {
            Self::Mobi => path
                .extension()
                .and_then(|extension| extension.to_str())
                .map(|extension| extension.to_ascii_lowercase()),
            Self::Fb2 => Some("fb2".to_string()),
            Self::Fbz => Some("fbz".to_string()),
            Self::Cbz => Some("cbz".to_string()),
            Self::Epub | Self::Pdf | Self::Txt | Self::Markdown | Self::Html => None,
        }
    }
}

pub(super) fn unsupported_format() -> AppError {
    AppError::Other("UNSUPPORTED_FORMAT".to_string())
}

pub(super) fn detect_import_format(path: &Path) -> AppResult<ImportFormat> {
    let metadata = fs::metadata(path)?;
    if !metadata.is_file()
        || metadata.len() > MAX_TEXT_IMPORT_BYTES
            && matches!(
                path.extension().and_then(|ext| ext.to_str()),
                Some(ext) if ext.eq_ignore_ascii_case("txt")
                    || ext.eq_ignore_ascii_case("md")
                    || ext.eq_ignore_ascii_case("markdown")
                    || ext.eq_ignore_ascii_case("html")
                    || ext.eq_ignore_ascii_case("htm")
            )
    {
        return Err(unsupported_format());
    }
    let mut file = fs::File::open(path)?;
    let mut header = [0_u8; 8 * 1024];
    let read = file.read(&mut header)?;
    let header = &header[..read];
    if header.starts_with(b"%PDF-") {
        return Ok(ImportFormat::Pdf);
    }
    if header.starts_with(b"PK\x03\x04") {
        let file = fs::File::open(path)?;
        let mut archive =
            ZipArchive::new(file).map_err(|_| AppError::Other("INVALID_CONTAINER".to_string()))?;
        let mimetype = inspect_zip_mimetype(&mut archive);
        let container_entry = find_container_xml_entry(&mut archive);
        let is_epub = match (mimetype, container_entry.as_deref()) {
            (ZipMimetype::Epub, Some(_)) => true,
            (ZipMimetype::Missing, Some(container)) => {
                archive_has_valid_container_opf(&mut archive, container)
            }
            _ => false,
        };
        if is_epub {
            if epub::archive_has_content_drm(&mut archive) {
                return Err(AppError::Other(EPUB_DRM_PROTECTED.to_string()));
            }
            return Ok(ImportFormat::Epub);
        }
        let ext = path.extension().and_then(|ext| ext.to_str()).unwrap_or("");
        let entries = archive
            .file_names()
            .filter_map(Result::ok)
            .map(|name| name.to_ascii_lowercase())
            .collect::<Vec<_>>();
        if ext.eq_ignore_ascii_case("fbz") && entries.iter().any(|name| name.ends_with(".fb2")) {
            return Ok(ImportFormat::Fbz);
        }
        if ext.eq_ignore_ascii_case("cbz")
            && entries.iter().any(|name| {
                name.ends_with(".jpg")
                    || name.ends_with(".jpeg")
                    || name.ends_with(".png")
                    || name.ends_with(".gif")
                    || name.ends_with(".webp")
            })
        {
            return Ok(ImportFormat::Cbz);
        }
        return Err(AppError::Other("INVALID_CONTAINER".to_string()));
    }

    let ext = path.extension().and_then(|ext| ext.to_str()).unwrap_or("");
    if matches!(ext.to_ascii_lowercase().as_str(), "mobi" | "azw" | "azw3")
        && header.len() >= 68
        && &header[60..68] == b"BOOKMOBI"
    {
        return Ok(ImportFormat::Mobi);
    }
    // Search the raw bytes, not a decoded string: FB2 files are often
    // windows-1251 or KOI8-R (declared in the XML prolog, which the
    // reader honours), and an 8 KiB read can end mid-character in a
    // UTF-8 file. Either made `from_utf8` fail and the book was
    // rejected as unsupported. The root tag is ASCII in every
    // single-byte or UTF-8 encoding.
    if ext.eq_ignore_ascii_case("fb2")
        && header
            .windows(b"<fictionbook".len())
            .any(|window| window.eq_ignore_ascii_case(b"<fictionbook"))
    {
        return Ok(ImportFormat::Fb2);
    }
    let is_text_extension = || {
        ext.eq_ignore_ascii_case("txt")
            || ext.eq_ignore_ascii_case("md")
            || ext.eq_ignore_ascii_case("markdown")
            || ext.eq_ignore_ascii_case("html")
            || ext.eq_ignore_ascii_case("htm")
    };
    // UTF-16 text contains NUL bytes by design. Inspect the BOM — or, when
    // absent, UTF-16 byte-pair structure — before the generic binary guard so
    // decode_txt can handle UTF-16 LE/BE with or without a BOM.
    let is_prefix = (read as u64) < metadata.len();
    if is_text_extension()
        && (encoding_rs::Encoding::for_bom(header).is_some()
            || !header.contains(&0)
            || detect_utf16_without_bom(header, metadata.len().is_multiple_of(2), is_prefix)
                .is_some())
    {
        return match ext.to_ascii_lowercase().as_str() {
            "txt" => Ok(ImportFormat::Txt),
            "md" | "markdown" => Ok(ImportFormat::Markdown),
            "html" | "htm" => Ok(ImportFormat::Html),
            _ => Err(unsupported_format()),
        };
    }
    Err(unsupported_format())
}

pub(super) fn decode_txt(bytes: &[u8]) -> AppResult<String> {
    if bytes.len() as u64 > MAX_TEXT_IMPORT_BYTES {
        return Err(AppError::Other("TEXT_FILE_TOO_LARGE".to_string()));
    }
    if bytes.is_empty() {
        return Ok(String::new());
    }
    if let Some((encoding, bom_len)) = encoding_rs::Encoding::for_bom(bytes) {
        let (text, had_errors) = encoding.decode_without_bom_handling(&bytes[bom_len..]);
        if !had_errors || TextQuality::analyze(&text).is_acceptable_text(encoding) {
            return Ok(text.into_owned());
        }
        return Err(AppError::Other("ENCODING_UNCERTAIN".to_string()));
    }
    if let Some(utf16) = detect_utf16_without_bom(bytes, bytes.len().is_multiple_of(2), false) {
        let (text, had_errors) = utf16.decode_without_bom_handling(bytes);
        if !had_errors || TextQuality::analyze(&text).is_acceptable_text(utf16) {
            return Ok(text.into_owned());
        }
        return Err(AppError::Other("ENCODING_UNCERTAIN".to_string()));
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        let stats = TextQuality::analyze(text);
        if stats.nul_chars == 0 && stats.bad_controls * 500 < stats.total.max(1) {
            return Ok(text.to_string());
        }
        return Err(AppError::Other("ENCODING_UNCERTAIN".to_string()));
    }

    // Valid multibyte UTF-8 sequences are exponentially unlikely by chance;
    // catch UTF-8 files with a few corrupted bytes before chardetng falls back
    // to a lossless single-byte encoding like Windows-1252.
    let (utf8_lossy, _) = encoding_rs::UTF_8.decode_without_bom_handling(bytes);
    let utf8_stats = TextQuality::analyze(&utf8_lossy);
    if utf8_stats.is_acceptable_text(encoding_rs::UTF_8)
        && utf8_stats.non_ascii_valid >= 4
        && utf8_stats.non_ascii_valid > utf8_stats.replacements * 4
    {
        return Ok(utf8_lossy.into_owned());
    }

    let mut detector = chardetng::EncodingDetector::new();
    detector.feed(bytes, true);
    let guessed = detector.guess(None, true);

    // Trust chardetng's language-model guess whenever it decodes cleanly or
    // within the sparse-corruption budget (prevents GB18030 from masking a
    // Shift_JIS/Big5/EUC-KR file that happens to contain one bad byte).
    if guessed != encoding_rs::UTF_8 {
        let (text, _) = guessed.decode_without_bom_handling(bytes);
        if TextQuality::analyze(&text).is_acceptable_text(guessed) {
            return Ok(text.into_owned());
        }
    }

    let mut candidates = Vec::with_capacity(6);
    for encoding in [
        guessed,
        encoding_rs::UTF_8,
        encoding_rs::GB18030,
        encoding_rs::BIG5,
        encoding_rs::SHIFT_JIS,
        encoding_rs::EUC_KR,
    ] {
        if !candidates.contains(&encoding) {
            candidates.push(encoding);
        }
    }

    let is_sampled = bytes.len() > ENCODING_SAMPLE_BYTES;
    let sample = &bytes[..bytes.len().min(ENCODING_SAMPLE_BYTES)];
    let mut best: Option<(&'static encoding_rs::Encoding, i64, Option<String>)> = None;

    for encoding in candidates {
        let (decoded, _) = encoding.decode_without_bom_handling(sample);
        // A fixed-size prefix cut can split a trailing multibyte sequence.
        let evaluated = if is_sampled {
            decoded.strip_suffix('\u{FFFD}').unwrap_or(&decoded)
        } else {
            &decoded
        };
        let stats = TextQuality::analyze(evaluated);
        if !stats.is_acceptable_text(encoding) {
            continue;
        }
        let score = stats.score(encoding, guessed);
        if best.as_ref().is_none_or(|(_, best_score, _)| score > *best_score) {
            best = Some((
                encoding,
                score,
                (!is_sampled).then(|| decoded.into_owned()),
            ));
        }
    }

    if let Some((encoding, _, full_text)) = best {
        if let Some(text) = full_text {
            return Ok(text);
        }
        let (text, _) = encoding.decode_without_bom_handling(bytes);
        if TextQuality::analyze(&text).is_acceptable_text(encoding) {
            return Ok(text.into_owned());
        }
    }

    Err(AppError::Other("ENCODING_UNCERTAIN".to_string()))
}

pub(crate) fn source_sha256(path: &Path) -> AppResult<String> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// What a file looked like when it was hashed. When all of these still match,
/// the bytes are assumed unchanged: an in-place rewrite keeping size, mtime
/// and ctime (and the inode on Unix) is not something any writer here does.
#[derive(Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<std::time::SystemTime>,
    extra: Option<(u64, u64, i64, i64)>,
}

impl FileStamp {
    fn of(meta: &fs::Metadata) -> Self {
        Self {
            len: meta.len(),
            modified: meta.modified().ok(),
            extra: crate::platform::file_identity::extra_stamp(meta),
        }
    }
}

const HASH_CACHE_LIMIT: usize = 64;

type HashCache = std::collections::HashMap<std::path::PathBuf, (FileStamp, String)>;

fn hash_cache() -> &'static std::sync::Mutex<HashCache> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashCache>> = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// [`source_sha256`], remembered in memory per path while the file's size,
/// times (and inode on Unix) stay the same. For read paths that hash the same
/// large file on every book open (OCR text assets, converted EPUBs); writers
/// that must prove the current bytes keep using [`source_sha256`].
pub(crate) fn source_sha256_cached(path: &Path) -> AppResult<String> {
    let before = FileStamp::of(&fs::metadata(path)?);
    if before.modified.is_none() {
        return source_sha256(path);
    }
    if let Some((stamp, hash)) = hash_cache().lock().ok().and_then(|c| c.get(path).cloned()) {
        if stamp == before {
            return Ok(hash);
        }
    }
    let hash = source_sha256(path)?;
    // Only remember a hash taken while the file held still.
    if FileStamp::of(&fs::metadata(path)?) == before {
        if let Ok(mut cache) = hash_cache().lock() {
            if cache.len() >= HASH_CACHE_LIMIT && !cache.contains_key(path) {
                cache.clear();
            }
            cache.insert(path.to_path_buf(), (before, hash.clone()));
        }
    }
    Ok(hash)
}

pub(super) fn markdown_to_text(markdown: &str) -> String {
    let options = MarkdownOptions::ENABLE_STRIKETHROUGH
        | MarkdownOptions::ENABLE_TABLES
        | MarkdownOptions::ENABLE_TASKLISTS;
    let mut text = String::new();
    for event in MarkdownParser::new_ext(markdown, options) {
        match event {
            MarkdownEvent::Text(value) | MarkdownEvent::Code(value) => text.push_str(&value),
            // A single newline inside a paragraph is only a soft wrap in the
            // source: Markdown renders it as a space, and only a blank line
            // starts a new paragraph. A hard break (two trailing spaces or a
            // backslash) is a real line break. Both are one UTF-16 unit, so
            // the offsets of the rest of the text are unchanged.
            MarkdownEvent::SoftBreak => text.push(' '),
            MarkdownEvent::HardBreak => text.push('\n'),
            MarkdownEvent::End(
                MarkdownTagEnd::Paragraph
                | MarkdownTagEnd::Heading(_)
                | MarkdownTagEnd::BlockQuote(_)
                | MarkdownTagEnd::CodeBlock
                | MarkdownTagEnd::Item
                | MarkdownTagEnd::TableRow,
            ) => text.push('\n'),
            _ => {}
        }
    }
    text
}

/// One paragraph per block element, with the inline markup inside it (`<em>`,
/// `<a>`, a source line break inside `<p>`) read as running text. The text
/// pipeline treats every line of an HTML book as its own paragraph, so a line
/// break may only ever come from a block boundary — or from `<pre>`, which
/// keeps its own lines.
pub(super) fn html_to_text(html: &str) -> String {
    use scraper::node::Node;

    const BLOCKS: &[&str] = &[
        "address",
        "article",
        "aside",
        "blockquote",
        "br",
        "dd",
        "details",
        "div",
        "dl",
        "dt",
        "figcaption",
        "figure",
        "footer",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "header",
        "hr",
        "li",
        "main",
        "nav",
        "ol",
        "p",
        "pre",
        "section",
        "summary",
        "table",
        "td",
        "th",
        "tr",
        "ul",
    ];

    fn walk(node: ego_tree::NodeRef<'_, Node>, in_pre: bool, out: &mut String) {
        match node.value() {
            Node::Text(text) if in_pre => {
                out.push_str(&text.replace(['\n', '\r'], "\u{0}"));
            }
            // Source line breaks inside running text are only whitespace;
            // the runs of spaces this leaves are collapsed below.
            Node::Text(text) => {
                out.extend(
                    text.chars()
                        .map(|c| if c.is_whitespace() { ' ' } else { c }),
                )
            }
            Node::Element(element) => {
                let name = element.name();
                let block = BLOCKS.contains(&name);
                if block {
                    out.push('\n');
                }
                for child in node.children() {
                    walk(child, in_pre || name == "pre", out);
                }
                if block {
                    out.push('\n');
                }
            }
            _ => {
                for child in node.children() {
                    walk(child, in_pre, out);
                }
            }
        }
    }

    // The document's `<title>` is metadata, not its first line: drop it with
    // its text, as ammonia already does for `<script>` and `<style>`.
    let cleaned = ammonia::Builder::default()
        .add_clean_content_tags(["title"])
        .clean(html)
        .to_string();
    let fragment = scraper::Html::parse_fragment(&cleaned);
    let mut text = String::new();
    walk(fragment.tree.root(), false, &mut text);
    // `<pre>` line breaks were parked as NUL so that the block split below
    // cannot see them; they come back as lines of the same block.
    text.split('\n')
        .map(|block| {
            block
                .split('\u{0}')
                .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
                .filter(|line| !line.is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .filter(|block| !block.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;
    use zip::write::SimpleFileOptions;

    fn encode_utf16_le(text: &str) -> Vec<u8> {
        text.encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect()
    }

    fn encode_utf16_be(text: &str) -> Vec<u8> {
        text.encode_utf16()
            .flat_map(|unit| unit.to_be_bytes())
            .collect()
    }

    fn write_zip(dir: &TempDir, name: &str, entries: &[(&str, &[u8])]) -> PathBuf {
        let path = dir.path().join(name);
        let file = fs::File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = SimpleFileOptions::default();
        for (entry, bytes) in entries {
            zip.start_file(*entry, options).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();
        path
    }

    const CONTAINER_XML: &[u8] = br#"<?xml version="1.0"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#;

    const MINIMAL_OPF: &[u8] = br#"<?xml version="1.0"?><package version="2.0"></package>"#;

    #[test]
    fn detect_and_decode_bomless_utf16_le_and_be_txt() {
        let dir = TempDir::new().unwrap();

        for (name, sample, bytes) in [
            (
                "en-le.txt",
                "Chapter 1\n\nIt was a bright cold day in April.",
                encode_utf16_le("Chapter 1\n\nIt was a bright cold day in April."),
            ),
            (
                "en-be.txt",
                "Chapter 1\n\nIt was a bright cold day in April.",
                encode_utf16_be("Chapter 1\n\nIt was a bright cold day in April."),
            ),
            (
                "zh-le.txt",
                "第一章 初见\n\n窗外下着细雨，灯光落在书页上。",
                encode_utf16_le("第一章 初见\n\n窗外下着细雨，灯光落在书页上。"),
            ),
            (
                "zh-be.txt",
                "第一話 旅立ち\n\n静かな朝に物語が始まる。",
                encode_utf16_be("第一話 旅立ち\n\n静かな朝に物語が始まる。"),
            ),
        ] {
            let path = dir.path().join(name);
            fs::write(&path, &bytes).unwrap();
            assert_eq!(
                detect_import_format(&path).unwrap(),
                ImportFormat::Txt,
                "{name} should be detected as txt"
            );
            assert_eq!(
                decode_txt(&bytes).unwrap(),
                sample,
                "{name} should decode accurately"
            );
        }
    }

    #[test]
    fn binary_files_renamed_to_txt_are_still_rejected() {
        let dir = TempDir::new().unwrap();

        let png = [
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H',
            b'D', b'R', 0x00, 0x00, 0x01, 0x00,
        ];
        let elf = [
            0x7F, b'E', b'L', b'F', 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x02, 0x00, 0x3E, 0x00,
        ];
        // Deterministic pseudo-random binary payload with NULs.
        let mut random_with_nuls = Vec::with_capacity(512);
        let mut state: u32 = 0x1234_5678;
        for _ in 0..512 {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            random_with_nuls.push((state >> 24) as u8);
        }
        random_with_nuls[10] = 0;
        random_with_nuls[21] = 0;

        for (name, bytes) in [
            ("fake-png.txt", png.as_slice()),
            ("fake-elf.txt", elf.as_slice()),
            ("random.txt", random_with_nuls.as_slice()),
        ] {
            let path = dir.path().join(name);
            fs::write(&path, bytes).unwrap();
            let err = detect_import_format(&path).unwrap_err();
            assert_eq!(
                err.to_string(),
                "UNSUPPORTED_FORMAT",
                "{name} must be rejected as UNSUPPORTED_FORMAT"
            );
            let decode_err = decode_txt(bytes).unwrap_err();
            assert_eq!(
                decode_err.to_string(),
                "ENCODING_UNCERTAIN",
                "{name} must fail decode_txt as ENCODING_UNCERTAIN"
            );
        }
    }

    #[test]
    fn decode_txt_tolerates_sparse_corrupted_bytes_across_common_encodings() {
        let zh_body = "第一章 漫长的雨夜\n\n窗外的街灯映在湿漉漉的石板路上，行人撑着伞匆匆走过。他合上手中的旧笔记本，轻轻叹了一口气。".repeat(12);
        let ja_body = "第一話 静かな朝\n\n古い図書館の窓から柔らかな光が差し込み、机の上に並べられた本を照らしていた。".repeat(12);
        let ko_body = "제1장 새벽의 기록\n\n오래된 서점의 창문 너머로 차가운 바람이 불어오고, 책장 사이로 햇살이 스며들었다.".repeat(12);

        // UTF-8 with 1 stray invalid byte.
        let mut utf8_corrupt = zh_body.as_bytes().to_vec();
        utf8_corrupt.insert(utf8_corrupt.len() / 2, 0xFF);
        let decoded_utf8 = decode_txt(&utf8_corrupt).unwrap();
        assert!(decoded_utf8.contains("第一章 漫长的雨夜"));
        assert!(decoded_utf8.contains('\u{FFFD}'));

        // GB18030 with 1 stray invalid byte.
        let (gb_encoded, _, _) = encoding_rs::GB18030.encode(&zh_body);
        let mut gb_corrupt = gb_encoded.into_owned();
        gb_corrupt.push(0xFF);
        let decoded_gb = decode_txt(&gb_corrupt).unwrap();
        assert!(decoded_gb.contains("第一章 漫长的雨夜"));

        // Big5 with 1 stray invalid byte.
        let zh_trad = "第一章 漫長的雨夜\n\n窗外的街燈映在濕漉漉的石板路上，行人撐著傘匆匆走過，書頁在燈下泛著柔和的光。".repeat(12);
        let (big5_encoded, _, _) = encoding_rs::BIG5.encode(&zh_trad);
        let mut big5_corrupt = big5_encoded.into_owned();
        big5_corrupt.push(0xFF);
        let decoded_big5 = decode_txt(&big5_corrupt).unwrap();
        assert!(decoded_big5.contains("第一章 漫長的雨夜"));

        // Shift_JIS with 1 stray invalid byte.
        let (sjis_encoded, _, _) = encoding_rs::SHIFT_JIS.encode(&ja_body);
        let mut sjis_corrupt = sjis_encoded.into_owned();
        sjis_corrupt.push(0xFD);
        let decoded_sjis = decode_txt(&sjis_corrupt).unwrap();
        assert!(decoded_sjis.contains("第一話 静かな朝"));

        // EUC-KR with 1 stray invalid byte.
        let (euckr_encoded, _, _) = encoding_rs::EUC_KR.encode(&ko_body);
        let mut euckr_corrupt = euckr_encoded.into_owned();
        euckr_corrupt.push(0xFF);
        let decoded_euckr = decode_txt(&euckr_corrupt).unwrap();
        assert!(decoded_euckr.contains("제1장 새벽의 기록"));
    }

    #[test]
    fn decode_txt_rejects_high_garbage_non_nul_binary_payload() {
        let mut garbage = Vec::with_capacity(1024);
        let mut state: u32 = 0xCAFE_BABE;
        for _ in 0..1024 {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let byte = ((state >> 24) as u8).max(1);
            garbage.push(byte);
        }
        let err = decode_txt(&garbage).unwrap_err();
        assert_eq!(err.to_string(), "ENCODING_UNCERTAIN");
    }

    #[test]
    fn detect_import_format_accepts_wild_epub_missing_mimetype() {
        let dir = TempDir::new().unwrap();
        let path = write_zip(
            &dir,
            "wild.epub",
            &[
                ("META-INF/container.xml", CONTAINER_XML),
                ("OEBPS/content.opf", MINIMAL_OPF),
                ("OEBPS/ch1.xhtml", b"<html><body><p>Hello</p></body></html>"),
            ],
        );
        assert_eq!(detect_import_format(&path).unwrap(), ImportFormat::Epub);
    }

    #[test]
    fn detect_import_format_rejects_non_epub_zip_archives() {
        let dir = TempDir::new().unwrap();

        let plain_zip = write_zip(&dir, "archive.zip", &[("readme.txt", b"hello")]);
        let docx = write_zip(
            &dir,
            "doc.docx",
            &[
                ("[Content_Types].xml", b"<Types/>"),
                ("word/document.xml", b"<w:document/>"),
            ],
        );
        let apk = write_zip(
            &dir,
            "app.apk",
            &[
                ("META-INF/MANIFEST.MF", b"Manifest-Version: 1.0\n"),
                ("AndroidManifest.xml", b"<manifest/>"),
            ],
        );
        let odt = write_zip(
            &dir,
            "writer.odt",
            &[
                ("mimetype", b"application/vnd.oasis.opendocument.text"),
                ("META-INF/container.xml", CONTAINER_XML),
                ("OEBPS/content.opf", MINIMAL_OPF),
            ],
        );
        let missing_opf = write_zip(
            &dir,
            "broken.epub",
            &[("META-INF/container.xml", CONTAINER_XML)],
        );

        for path in [plain_zip, docx, apk, odt, missing_opf] {
            let err = detect_import_format(&path).unwrap_err();
            assert_eq!(
                err.to_string(),
                "INVALID_CONTAINER",
                "{path:?} must be rejected as INVALID_CONTAINER"
            );
        }
    }

    #[test]
    fn detect_import_format_blocks_drm_epub_and_allows_obfuscated_fonts() {
        let dir = TempDir::new().unwrap();

        let drm_xml = br#"<?xml version="1.0"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/ch1.xhtml"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>"#;

        let drm_epub = write_zip(
            &dir,
            "drm.epub",
            &[
                ("mimetype", b"application/epub+zip"),
                ("META-INF/container.xml", CONTAINER_XML),
                ("META-INF/encryption.xml", drm_xml),
                ("OEBPS/content.opf", MINIMAL_OPF),
                ("OEBPS/ch1.xhtml", b"ciphertext"),
            ],
        );
        assert_eq!(
            detect_import_format(&drm_epub).unwrap_err().to_string(),
            EPUB_DRM_PROTECTED
        );

        let drm_no_mime = write_zip(
            &dir,
            "drm-no-mime.epub",
            &[
                ("META-INF/container.xml", CONTAINER_XML),
                ("META-INF/encryption.xml", drm_xml),
                ("OEBPS/content.opf", MINIMAL_OPF),
                ("OEBPS/ch1.xhtml", b"ciphertext"),
            ],
        );
        assert_eq!(
            detect_import_format(&drm_no_mime).unwrap_err().to_string(),
            EPUB_DRM_PROTECTED
        );

        let font_obf_xml = br#"<?xml version="1.0"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/Fonts/Body.otf"/></enc:CipherData>
  </enc:EncryptedData>
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://ns.adobe.com/pdf/enc#RC"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/Fonts/Title.ttf"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>"#;

        let ok_fonts = write_zip(
            &dir,
            "fonts.epub",
            &[
                ("mimetype", b"application/epub+zip"),
                ("META-INF/container.xml", CONTAINER_XML),
                ("META-INF/encryption.xml", font_obf_xml),
                ("OEBPS/content.opf", MINIMAL_OPF),
                ("OEBPS/ch1.xhtml", b"<html><body><p>ok</p></body></html>"),
            ],
        );
        assert_eq!(detect_import_format(&ok_fonts).unwrap(), ImportFormat::Epub);
    }

    #[test]
    fn cached_source_hash_follows_file_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ocr.txt");
        fs::write(&path, b"first").unwrap();
        let first = source_sha256_cached(&path).unwrap();
        assert_eq!(first, source_sha256(&path).unwrap());
        assert_eq!(source_sha256_cached(&path).unwrap(), first);

        // Same length, new bytes: size alone must not keep the old hash.
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&path, b"secnd").unwrap();
        assert_eq!(
            source_sha256_cached(&path).unwrap(),
            source_sha256(&path).unwrap()
        );
        assert_ne!(source_sha256_cached(&path).unwrap(), first);

        fs::remove_file(&path).unwrap();
        assert!(source_sha256_cached(&path).is_err());
    }

    /// `cargo test --release -- --ignored --nocapture hash_cache_timing`
    #[test]
    #[ignore]
    fn hash_cache_timing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.txt");
        let mb: usize = std::env::var("HASH_MB")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(400);
        fs::write(&path, vec![b'a'; mb << 20]).unwrap();
        for round in 0..5 {
            let t = std::time::Instant::now();
            source_sha256(&path).unwrap();
            let plain = t.elapsed();
            let t = std::time::Instant::now();
            source_sha256_cached(&path).unwrap();
            let cached = t.elapsed();
            println!("round {round}: {mb} MB uncached {plain:?}, cached {cached:?}");
        }
    }
}
