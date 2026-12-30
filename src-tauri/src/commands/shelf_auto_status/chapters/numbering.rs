//! Which number a chapter goes by in 「整理这本书」: the one rule for the menu,
//! the shelf and an order.
//!
//! Numbers run through the whole book, 1 for its first chapter. A file is not
//! a chapter: a page that only says 「Part Two」 goes with the chapter after it,
//! and what comes before a chapter the book itself calls the first goes with
//! that one. So whatever is in the book is in some number; only the
//! publisher's own pages at either end have none, and 「整理整本书」 still does
//! those. In a PDF the numbers are the pages.

use super::*;

/// No more text than this is a heading by itself.
const HEADING_CHARS: i64 = 60;
/// A publisher's page is short; the notes behind the text need not be.
const PUBLISHER_CHARS: i64 = 5_000;

#[derive(Debug, Clone, Default)]
pub(super) struct Section {
    pub(super) index: i64,
    pub(super) href: String,
    pub(super) title: String,
    /// How much text it has.
    pub(super) chars: i64,
}

fn plain(name: &str) -> String {
    name.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

impl Section {
    /// The file's name without folder and ending.
    fn stem(&self) -> &str {
        let file = self.href.split('#').next().unwrap_or_default();
        let file = file.rsplit('/').next().unwrap_or_default();
        file.split('.').next().unwrap_or_default()
    }

    fn is_heading(&self) -> bool {
        self.chars <= HEADING_CHARS
    }

    fn is_named(&self, names: &[&str]) -> bool {
        names.contains(&plain(self.stem()).as_str())
            || names.contains(&plain(&self.title).as_str())
    }

    /// Whether it is one of the publisher's pages, before or after the text.
    fn is_publishers(&self, after: bool) -> bool {
        const PAGES: [&str; 20] = [
            "cover", "titlepage", "halftitlepage", "halftitle", "imprint", "copyright",
            "copyrightpage", "uncopyright", "colophon", "toc", "contents", "tableofcontents",
            "nav", "封面", "扉页", "书名页", "版权", "版权页", "版权信息", "目录",
        ];
        const NOTES: [&str; 6] = ["endnotes", "footnotes", "notes", "index", "注释", "索引"];
        // Any file can be called `index`, so a title comes first here.
        let notes = || match self.title.trim() {
            "" => ["endnotes", "footnotes", "notes"].contains(&plain(self.stem()).as_str()),
            _ => NOTES.contains(&plain(&self.title).as_str()),
        };
        (self.chars <= PUBLISHER_CHARS && self.is_named(&PAGES)) || (after && notes())
    }

    /// Whether the book calls this its first chapter.
    fn is_first_chapter(&self) -> bool {
        // `chapter-1`, `ch01`, `chapter-1-1`, but not `chapter-12`.
        let stem = self.stem().to_lowercase();
        let number = ["chapter", "chap", "ch"].iter().find_map(|word| stem.strip_prefix(word));
        let number = number.map(|rest| rest.trim_start_matches(['-', '_']).trim_start_matches('0'));
        let ends = |rest: &str| !rest.starts_with(|c: char| c.is_ascii_digit());
        if number.and_then(|rest| rest.strip_prefix('1')).is_some_and(ends) {
            return true;
        }
        let title = self.title.trim().to_lowercase();
        if let Some(rest) = title.strip_prefix('第') {
            let rest = rest.trim_start().strip_prefix(['1', '一']).map(str::trim_start);
            return rest.is_some_and(|rest| rest.starts_with(['章', '回', '节', '節']));
        }
        let (named, rest) = match title.strip_prefix("chapter ") {
            Some(rest) => (true, rest.trim_start()),
            None => (false, title.as_str()),
        };
        let word = rest.split(|c: char| !c.is_alphanumeric()).next().unwrap_or_default();
        let after = rest[word.len()..].trim_start();
        // 「I」 begins a sentence as well.
        (["1", "i"].contains(&word) && (named || after.is_empty() || after.starts_with(['.', ':', '：', '—'])))
            || (named && word == "one")
    }
}

/// The sections of each number, 1 first. Of a PDF a page without text has
/// none.
pub(super) fn number(sections: &[Section], pages: bool) -> Vec<Vec<i64>> {
    if pages {
        let last = sections.iter().map(|section| section.index).max().unwrap_or(-1);
        let mut numbers = vec![Vec::new(); (last + 1) as usize];
        for section in sections {
            numbers[section.index as usize].push(section.index);
        }
        return numbers;
    }
    let is_text = |section: &Section, after| !section.is_heading() && !section.is_publishers(after);
    let first = sections.iter().position(|section| is_text(section, false)).unwrap_or(0);
    let last = sections.iter().rposition(|section| is_text(section, true)).unwrap_or(sections.len());
    let kept: Vec<&Section> = sections
        .iter()
        .enumerate()
        .filter(|(at, section)| (first..=last).contains(at) || !section.is_publishers(*at > last))
        .map(|(_, section)| section)
        .collect();
    let headings = kept.iter().filter(|section| section.is_heading()).count();
    // A book of very short pieces: they are what it is made of.
    let join_headings = headings * 2 <= kept.len();

    let mut numbers: Vec<Vec<&Section>> = Vec::new();
    let mut open = false;
    for section in kept {
        match numbers.last_mut().filter(|_| open) {
            Some(number) => number.push(section),
            None => numbers.push(vec![section]),
        }
        open = join_headings && section.is_heading();
    }
    // Headings after the last chapter.
    if open && numbers.len() > 1 {
        let rest = numbers.pop().unwrap_or_default();
        if let Some(number) = numbers.last_mut() {
            number.extend(rest);
        }
    }

    // A long introduction is a chapter of its own, and so is all before it.
    let chars = |numbers: &[Vec<&Section>]| -> i64 {
        numbers.iter().flatten().map(|section| section.chars).sum()
    };
    let one = numbers
        .iter()
        .position(|number| number.iter().any(|section| section.is_first_chapter()))
        .filter(|at| chars(&numbers[..*at]) * 10 <= chars(&numbers));
    if let Some(at) = one {
        let front: Vec<&Section> = numbers.drain(..at).flatten().collect();
        numbers[0].splice(0..0, front);
    }
    let indexes = |number: Vec<&Section>| number.iter().map(|section| section.index).collect();
    numbers.into_iter().map(indexes).collect()
}

/// A book's numbers, by its index as it is now, and whether they are pages.
pub(super) fn of_book(conn: &Connection, book_id: &str) -> AppResult<(Vec<Vec<i64>>, bool)> {
    let pages: bool = conn.query_row(
        "SELECT COALESCE(render_format, format, '') = 'pdf' FROM books WHERE id = ?1",
        params![book_id],
        |row| row.get(0),
    )?;
    let sections = conn
        .prepare_cached(
            "SELECT section_index, COALESCE(MAX(section_href), ''),
                    COALESCE(MAX(section_title), ''), SUM(LENGTH(text))
             FROM book_chunks WHERE book_id = ?1 GROUP BY section_index ORDER BY section_index",
        )?
        .query_map(params![book_id], |row| {
            Ok(Section {
                index: row.get(0)?,
                href: row.get(1)?,
                title: row.get(2)?,
                chars: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok((number(&sections, pages), pages))
}

/// The number `section` is in, or the last one before it. A page has its own,
/// with text or without.
pub(super) fn number_at(numbers: &[Vec<i64>], pages: bool, section: i64) -> i64 {
    if pages {
        return (section + 1).max(1);
    }
    let before = |number: &Vec<i64>| number.first().is_some_and(|first| *first <= section);
    numbers.iter().rposition(before).map_or(1, |at| at as i64 + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `name:chars`, or `name*n:chars` for n files `name-1`, `name-2`…
    fn book(outline: &str) -> Vec<Section> {
        let mut sections = Vec::new();
        for item in outline.split_whitespace() {
            let (name, chars) = item.split_once(':').unwrap();
            let (name, times) = name.split_once('*').unwrap_or((name, ""));
            for n in 1..=times.parse().unwrap_or(1) {
                let stem = if times.is_empty() { name.into() } else { format!("{name}-{n}") };
                sections.push(Section {
                    index: sections.len() as i64,
                    href: format!("text/{stem}.xhtml"),
                    title: String::new(),
                    chars: chars.parse().unwrap(),
                });
            }
        }
        sections
    }

    fn numbers(outline: &str) -> Vec<Vec<i64>> {
        number(&book(outline), false)
    }

    #[test]
    fn numbers_follow_the_books_own_chapters_and_leave_no_text_out() {
        // As War and Peace, Moby Dick and Bleak House begin and end.
        let war = numbers(
            "titlepage:76 imprint:1195 dramatis-personae:3224 halftitlepage:13 book-1:6
             part-1-1:11 chapter-1*28:9000 part-1-2:12 chapter-2*21:9000 epilogue:8
             epilogue-1:24 epilogue-1-x*16:7000 endnotes:6468 colophon:1055 uncopyright:2060",
        );
        assert_eq!(war.len(), 28 + 21 + 16);
        assert_eq!(war[0], [2, 3, 4, 5, 6]);
        assert_eq!(war[28], [34, 35], "the page of a part goes with its first chapter");
        assert_eq!(war[49], [56, 57, 58]);
        let moby = numbers(
            "titlepage:30 imprint:1195 dedication:88 etymology:1145 extracts:19840
             halftitlepage:23 chapter*135:9000 epilogue:1505 endnotes:13110 colophon:962",
        );
        assert_eq!((moby.len(), moby[1].as_slice()), (136, [7].as_slice()));
        assert_eq!(moby[135], [141]);
        assert_eq!(numbers("titlepage:32 preface:4365 chapter*67:14994")[66], [68]);
    }

    #[test]
    fn what_only_looks_like_a_front_page_keeps_its_place() {
        // A scholar's introduction is not chapter 1's.
        assert_eq!(numbers("introduction:90000 chapter*3:9000").len(), 4);
        // Very short pieces, with nothing but themselves.
        assert_eq!(numbers("haiku*30:50").len(), 30);
        assert_eq!(numbers("a:9000 mother-is-a-fish:20 b:9000"), [vec![0], vec![1, 2]]);
        // A publisher's page only counts as one at the ends, and only if short.
        assert_eq!(numbers("a:9000 contents:900 b:9000 colophon:900").len(), 3);
        assert_eq!(numbers("contents:9000 b:9000").len(), 2);
        // Nor is a chapter whose file has a common name.
        assert_eq!(numbers("index:9000 b:9000 c:9000").len(), 3);
        assert_eq!(numbers("notes:9000 b:9000 index:9000 endnotes:9000").len(), 3);
        assert_eq!(numbers("a:9000 the-end:7"), [vec![0, 1]]);
        assert_eq!(numbers("part-1:7"), [vec![0]]);
        assert_eq!(numbers("titlepage:7"), [vec![0]], "all there is");
        assert!(numbers("").is_empty());
    }

    #[test]
    fn a_first_chapter_is_known_by_its_title_too() {
        let first = |title: &str| Section { title: title.into(), ..Section::default() };
        for title in ["I", "1", "1. Loomings", "I: In Chancery", "Chapter One", "CHAPTER I", "第一回 靈根", "第1章", "第一節"] {
            assert!(first(title).is_first_chapter(), "{title}");
        }
        for title in ["", "II", "10", "I Am Legend", "1984", "Chapter 12", "Chapter Ten", "第十一章", "第一"] {
            assert!(!first(title).is_first_chapter(), "{title}");
        }
    }

    #[test]
    fn the_numbers_of_a_pdf_are_its_pages() {
        let page = |index| Section { index, chars: 9, ..Section::default() };
        let numbers = number(&[page(0), page(3)], true);
        assert_eq!(numbers, [vec![0], vec![], vec![], vec![3]]);
        assert_eq!([-1, 0, 1, 3, 9].map(|section| number_at(&numbers, true, section)), [1, 1, 2, 4, 10]);
        assert_eq!(number_at(&[], false, 5), 1);
    }

    /// `LANTERN_BOOKS=<folder of epubs> cargo test … -- --ignored --nocapture`
    #[test]
    #[ignore = "needs the public-domain books of the release `test-assets-v1`"]
    fn real_books() {
        let folder = std::env::var("LANTERN_BOOKS").unwrap();
        for file in std::fs::read_dir(folder).unwrap() {
            let path = file.unwrap().path();
            let text = crate::ai::grounding::extract::extract_epub(&path).unwrap();
            let sections: Vec<Section> = text
                .iter()
                .map(|section| Section {
                    index: section.section_index,
                    href: section.section_href.clone().unwrap_or_default(),
                    title: section.section_title.clone().unwrap_or_default(),
                    chars: section.blocks.iter().map(|b| b.text.chars().count() as i64).sum(),
                })
                .collect();
            let numbers = number(&sections, false);
            let left: Vec<_> = sections
                .iter()
                .filter(|section| !numbers.iter().flatten().any(|index| *index == section.index))
                .map(|section| format!("{} ({})", section.title, section.chars))
                .collect();
            println!("{path:?}: {} files, {} numbers", sections.len(), numbers.len());
            println!("  1: {:?}, last: {:?}, without: {left:?}", numbers.first(), numbers.last());
        }
    }
}
