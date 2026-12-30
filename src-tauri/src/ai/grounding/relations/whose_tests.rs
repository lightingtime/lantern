use std::collections::BTreeSet as Set;

use super::*;
use crate::ai::grounding::relations::groups::tests::Book;

impl Book {
    fn whose(&self) -> Whose {
        self.linked(&[])
    }

    fn linked(&self, links: &[NameLink]) -> Whose {
        Whose::new(&self.rows, self.spans(), &self.said, links)
    }
}

/// As long as the app lets a name be out of print, in chunks.
const SILENCE: i64 = 300;

const SORTS: [&str; 3] = ["full", "given", "shared"];

/// Somebody's names on one page, each with its sort.
type Names<'a> = Vec<(&'a str, &'a str)>;

/// One page: all names of a person are said to be one's, and have a tie to the
/// names of the others and to a friend of the page.
fn page_of(book: Book, at: i64, people: &[&Names]) -> Book {
    let friend = format!("Xavier{at}");
    let (mut ties, mut lines) = (Vec::new(), Vec::new());
    for (nth, names) in people.iter().enumerate() {
        for (name, sort) in *names {
            ties.push((*name, &*friend));
            let others = people[nth + 1..].iter().flat_map(|other| other.iter());
            ties.extend(others.map(|(other, _)| (*name, *other)));
            let others = names.iter().map(|(other, _)| *other);
            let others: Vec<_> = others.filter(|other| other != name).collect();
            let others = if others.is_empty() {
                "none".into()
            } else {
                others.join(" | ")
            };
            lines.push(format!("{name} = {sort}. {others}"));
        }
    }
    let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
    book.page(at, &ties, &lines)
}

/// Pages from one line: "/" between pages, "+" between people of a page, "g"
/// before a given name and "s" before one that is passed on.
fn read(line: &str) -> Vec<Vec<Names<'_>>> {
    let names = line.split('/').map(|page| page.split('+').map(names));
    names.map(Iterator::collect).collect()
}

fn names(line: &str) -> Names<'_> {
    let sorted = line
        .split(',')
        .map(str::trim)
        .map(|name| match name.split_once(' ') {
            Some(("s", name)) => (name, "shared"),
            Some(("g", name)) => (name, "given"),
            _ => (name, "full"),
        });
    sorted.collect()
}

fn book_of(pages: &[Vec<Names>]) -> Book {
    (1..)
        .zip(pages)
        .fold(Book::default(), |book, (at, people)| {
            page_of(book, at, &people.iter().collect::<Vec<_>>())
        })
}

/// The same with the last chunk of each page, and each name in print since the
/// chunk the app would find: also as a part of a longer name.
fn book_at(pages: &[Vec<Names>], chunks: &[i64]) -> Book {
    let mut book = book_of(pages);
    let chunk = |page: i64| chunks[page as usize - 1];
    book.rows
        .iter_mut()
        .for_each(|row| row.chunk_index = chunk(row.chunk_index));
    let prints = |page: &Vec<Names>, name: &str| {
        page.iter()
            .flatten()
            .any(|(other, _)| match name.is_ascii() {
                true => format!(" {other} ").contains(&format!(" {name} ")),
                false => other.contains(name),
            })
    };
    for (at, row) in &mut book.said {
        let name = if row.other_name.is_empty() {
            &row.name
        } else {
            &row.other_name
        };
        let end = *at as usize;
        *at = chunk(*at);
        row.since_chunk = *at;
        for (page, read) in pages[..end].iter().zip(chunks).rev() {
            if prints(page, name) && row.since_chunk - read <= SILENCE {
                row.since_chunk = *read;
            }
        }
    }
    book
}

fn who(whose: &Whose, at: i64, name: &str) -> usize {
    whose.at(at, name).unwrap().0
}

fn orders(of: usize) -> Vec<Vec<usize>> {
    if of == 0 {
        return vec![Vec::new()];
    }
    let shorter = orders(of - 1).into_iter();
    shorter
        .flat_map(|order| {
            (0..of).map(move |at| {
                let mut order = order.clone();
                order.insert(at, of - 1);
                order
            })
        })
        .collect()
}

/// A father and a son who share a title: his own name, the son's, the son's in
/// full, the title with the family name, and the family name.
const FAMILIES: [&str; 6] = [
    "Henry/John/John Dashwood/Mr. Dashwood/Dashwood",
    "Kiríl Vladímirovich/Pierre/Pierre Bezúkhov/Count Bezúkhov/Bezúkhov",
    "Nikoláy Andréevich/Prince Andréy/Andréy Bolkónski/Prince Bolkónski/Bolkónski",
    "Jean/Thomas/Thomas Buddenbrook/Consul Buddenbrook/Buddenbrook",
    "Silas/Walter/Walter Pyncheon/Judge Pyncheon/Pyncheon",
    "大明/小明/王小明/王董事長/董事長",
];
const SORT_OF: [&str; 5] = ["given", "given", "full", "shared", "shared"];
/// Father; son; the title alone; the family name alone; the son in full.
const PAGES: [&[usize]; 5] = [&[0, 3, 4], &[1, 3, 4], &[3], &[4], &[2, 3]];

/// One thing wrong with the answers.
#[derive(Clone, Copy, PartialEq)]
enum Fault {
    None,
    /// A page without an answer.
    Unanswered(usize),
    /// On a page, a name with the wrong sort.
    Sort(usize, usize, &'static str),
    /// On a page, a name said to be one more that is not.
    Claim(usize, usize, usize),
}

/// Whether father and son are one in any order of the pages, near or far.
fn are_ever_one(family: &str, fault: Fault) -> bool {
    let family: Vec<&str> = family.split('/').collect();
    let read = |order: &[usize], gap: i64| {
        let mut book = Book::default();
        for (at, page) in (0..).step_by(gap as usize).zip(order) {
            let mut names: Vec<_> = PAGES[*page]
                .iter()
                .map(|n| (family[*n], SORT_OF[*n]))
                .collect();
            match fault {
                Fault::Sort(on, of, sort) if on == *page => names[of].1 = sort,
                _ => {}
            }
            book = page_of(book, at, &[&names]);
            match fault {
                Fault::Claim(on, of, more) if on == *page => {
                    let line = format!("{} = . {}", names[of].0, family[more]);
                    book = book.page(at, &[], &[&line]);
                }
                Fault::Unanswered(on) if on == *page => book.said.retain(|(page, _)| *page != at),
                _ => {}
            }
        }
        for (at, row) in &mut book.said {
            row.since_chunk = if gap > 300 { *at } else { 0 };
        }
        let whose = book.whose();
        let who = |page: usize, name: usize| {
            let step = order.iter().position(|one| *one == page).unwrap();
            who(&whose, step as i64 * gap, family[name])
        };
        who(0, 0) == who(1, 1) || who(0, 0) == who(4, 2)
    };
    let gap = |at: usize| [10, 400][at % 2];
    orders(5).iter().enumerate().any(|(at, order)| {
        read(order, gap(at)) || (fault == Fault::None && read(order, gap(at + 1)))
    })
}

#[test]
fn a_title_passed_on_joins_no_father_and_son_in_any_order() {
    for family in FAMILIES {
        assert!(!are_ever_one(family, Fault::None), "{family:?}");
    }
}

#[test]
fn nor_does_it_with_one_fault_in_the_answers() {
    let mut faults: Vec<Fault> = (0..5).map(Fault::Unanswered).collect();
    for (page, names) in PAGES.iter().enumerate() {
        for (at, name) in names.iter().enumerate() {
            let wrong = SORTS.into_iter().filter(|sort| *sort != SORT_OF[*name]);
            faults.extend(wrong.map(|sort| Fault::Sort(page, at, sort)));
            let more = (0..3).filter(|more| !names.contains(more));
            faults.extend(more.map(|more| Fault::Claim(page, at, more)));
        }
    }
    assert_eq!(faults.len(), 47);
    // The families don't depend on each other.
    std::thread::scope(|scope| {
        for family in FAMILIES {
            let faults = &faults;
            scope.spawn(move || {
                let mut faults = faults.iter().enumerate();
                let wrong = faults.find(|(_, fault)| are_ever_one(family, **fault));
                assert!(wrong.is_none(), "{family:?}, fault {}", wrong.unwrap().0);
            });
        }
    });
}

/// For each page, the first page whose first name is the same person as its own.
#[test]
fn the_same_people_in_every_order_of_the_pages() {
    for (line, wanted) in [
        // One man by all his names, until his father has the title too.
        (
            "g Prince Andréy / g Prince Andréy, s Prince Bolkónski / s Prince Bolkónski",
            "1 1 1",
        ),
        (
            "g Prince Andréy / g Prince Andréy, s Prince Bolkónski / s Prince Bolkónski \
             / Prince Nikoláy Bolkónski, s Prince Bolkónski",
            "1 1 3 4",
        ),
        (
            "s Mr. Gatsby, s Gatsby / Jay Gatsby, s Gatsby / s Gatsby",
            "1 1 1",
        ),
        // A shorter name is no bridge between two people.
        ("George Wilson / George B. Wilson", "1 1"),
        (
            "George Wilson / George B. Wilson / George C. Wilson",
            "1 2 3",
        ),
        (
            "John Dashwood, s Captain / John Smith, s Captain / g John, s Captain",
            "1 2 3",
        ),
        ("王小明, s 老師 / 李小明, s 老師 / g 小明, s 老師", "1 2 3"),
        (
            "George B. Wilson, Mr. George Wilson / George C. Wilson, Mr. George Wilson",
            "1 2",
        ),
        (
            "George C. Moor, Mr. George Moor, Dr. George Moor \
             / George D. Moor, Mr. George Moor, Dr. George Moor",
            "1 2",
        ),
        ("John B. Hale, g John, s Hale / John C. Hale, s Hale", "1 2"),
        (
            "John B. Moor, John Moor, Jack Moor / John C. Moor, Jack Moor",
            "1 2",
        ),
        // Nor is it when a longer name they share says they are one.
        (
            "John B. Moor, John Moor, Mr. Jack Moor / John C. Moor, Mr. Jack Moor",
            "1 2",
        ),
        // The same words, more often: neither is the longer name.
        ("Major Major / Major Major, Major Major Major Major", "1 1"),
        // A pet name is, if a passage says so.
        (
            "Elizabeth Bennet / Lizzy Bennet / Elizabeth Bennet, Lizzy Bennet",
            "1 1 1",
        ),
        // Husband and wife, and she is the same Becky.
        (
            "g Becky + Rawdon Crawley, g Rawdon, s Captain Crawley \
             / Mrs. Rawdon Crawley, g Becky + s Lord Steyne / Rawdon Crawley",
            "1 1 3",
        ),
        (
            "Emma Moor, Mrs. Emma Moor / Mrs. Emma Moor / Emma Moor",
            "1 1 1",
        ),
        // Ann and Nancy are tied, so the name between them joins nobody.
        ("g Ann, g Nan / g Nan, g Nancy / g Ann + g Nancy", "1 2 1"),
        // The book outvotes the first page, so who is Mr. Dashwood there?
        (
            "s Mr. Dashwood, John Dashwood / Henry Dashwood, s Mr. Dashwood + John Dashwood",
            "1 2",
        ),
    ] {
        let pages = read(line);
        for order in orders(pages.len()) {
            let mixed: Vec<_> = order.iter().map(|page| pages[*page].clone()).collect();
            let whose = book_of(&mixed).whose();
            let first = pages.iter().enumerate().map(|(page, people)| {
                let at = order.iter().position(|one| *one == page).unwrap();
                who(&whose, at as i64 + 1, people[0][0].0)
            });
            let first: Vec<usize> = first.collect();
            let page_of = |one| first.iter().position(|other| other == one).unwrap() + 1;
            let got: Vec<String> = first.iter().map(|one| page_of(one).to_string()).collect();
            assert_eq!(got.join(" "), wanted, "{line}, {order:?}");
        }
    }
}

#[test]
fn a_name_of_several_is_one_man_until_somebody_else_has_it() {
    let line =
        "George Wilson / George Wilson / George B. Wilson / George Wilson / George C. Wilson";
    let whose = book_of(&read(line)).whose();
    let who = [1, 2, 4].map(|at| who(&whose, at, "George Wilson"));
    assert!(who[0] == who[1] && who[1] != who[2]);
}

/// A bare given name, and the same in a longer name after a silence.
#[test]
fn a_bare_name_belongs_to_whoever_has_it_before_a_long_silence() {
    for (bare, long, ends) in [
        ("g 小翠", "王小翠, g 小翠", true),
        ("g Tíkhon", "Tíkhon Shcherbáty, g Tíkhon", true),
        // Read with the longer name alone, the silence is not known, so a maid
        // and somebody else long after are one: a known limit.
        ("g 小翠", "王小翠", false),
        ("g 小翠", "王小翠, s 王姑娘", false),
        // And a full name doesn't end by silence.
        ("George Wilson", "George B. Wilson", false),
    ] {
        let people = |pages: &[&str], chunks: &[i64]| -> Vec<usize> {
            let whose = book_at(&read(&pages.join(" / ")), chunks).whose();
            chunks
                .iter()
                .zip(pages)
                .map(|(at, page)| who(&whose, *at, names(page)[0].0))
                .collect()
        };
        let is_one = |all: &[usize]| all.iter().all(|one| *one == all[0]);
        assert!(is_one(&people(&[bare, long], &[10, 20])), "{long}");
        assert!(
            is_one(&people(&[bare, long, bare], &[10, 20, 30])),
            "{long}"
        );
        assert!(is_one(&people(&[bare, long], &[10, 310])), "{long}");
        assert!(
            is_one(&people(&[bare, bare, long], &[10, 200, 500])),
            "{long}"
        );
        assert_eq!(is_one(&people(&[bare, long], &[10, 311])), !ends, "{long}");
        let late = people(&[bare, bare, long], &[10, 20, 900]);
        assert!(late[0] == late[1] && (late[1] != late[2]) == ends, "{long}");
        // Whoever is known already keeps the name.
        assert!(is_one(&people(&[long, bare], &[10, 20])), "{long}");
        assert!(is_one(&people(&[long, bare], &[10, 900])), "{long}");
    }
}

/// Everybody, as the names of the passages each is read by.
fn everybody(whose: &Whose) -> Set<Set<(i64, String)>> {
    let name = |at: usize, name: &Name| {
        let text = whose.book.names[*name].text.clone();
        (whose.book.groups[at].page, text)
    };
    let of = |one: &Somebody| {
        let groups = one.groups.iter();
        let names = groups.flat_map(|at| {
            whose.book.groups[*at]
                .names
                .iter()
                .map(|one| name(*at, one))
        });
        names.collect()
    };
    whose.people.values().map(of).collect()
}

/// What the rule promises, in books put together at random.
#[test]
fn whatever_the_book_nobody_is_two_who_are_never_one() {
    let people = [
        "John B. Moor, John Moor, Mr. Jack Moor, Jack Moor, g John, g Jack, s Mr. Moor, s Captain",
        "John C. Moor, John Moor, Mr. John Moor, Jack Moor, g John, s Mr. Moor, s Captain",
        "George Moor, Dr. George Moor, Dr. Jack Moor, g George, g Jack, s Dr. Moor, s Captain",
        "Mrs. John B. Moor, Mrs. John Moor, Becky Moor, g Becky, s Mrs. Moor",
        "Mrs. George Moor, Becky Hale, g Becky, s Mrs. Moor, s Moor",
        "王小明, g 小明, s 王先生, s 老師",
        "李小明, g 小明, s 李先生, s 老師",
        "王小翠, g 小翠",
    ]
    .map(names);
    let mut seed = 7_u64;
    let mut below = |end: usize| {
        seed = seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (seed >> 33) as usize % end
    };
    for _ in 0..300 {
        let mut pages: Vec<Vec<Names>> = Vec::new();
        for _ in 0..2 + below(5) {
            let mut left: Vec<Names> = people.to_vec();
            let mut page: Vec<Names> = Vec::new();
            for _ in 0..1 + below(2) {
                let mut one = left.swap_remove(below(left.len()));
                let has = |name: &(&str, &str)| page.iter().flatten().any(|other| other == name);
                one.retain(|name| !has(name));
                while one.len() > 4 || (one.len() > 1 && below(3) == 0) {
                    one.remove(below(one.len()));
                }
                page.push(one);
            }
            pages.push(page);
        }
        let mut last = 0;
        let steps = pages.iter().map(|_| [1, 1, 299, 300, 301, 400][below(6)]);
        let chunks: Vec<i64> = steps
            .map(|step| {
                last += step;
                last
            })
            .collect();
        let book = book_at(&pages, &chunks);
        let whose = book.whose();
        for one in whose.people.values() {
            for (at, a) in one.groups.iter().enumerate() {
                for b in one.groups.iter().skip(at + 1) {
                    let names = [a, b].map(|at| whose.book.groups[*at].names.iter());
                    let [mine, his] = names.map(|all| all.map(|name| &whose.book.names[*name]));
                    let is_never = mine.clone().any(|a| his.clone().any(|b| a.is_never(b)));
                    let full = whose.full[*a].zip(whose.full[*b]);
                    let never = full.is_some_and(|(a, b)| whose.never.contains(&pair(a, b)));
                    let two = is_never || never || whose.book.ties.contains(&(*a, *b));
                    assert!(!two, "{pages:?}");
                }
            }
        }

        // Read twice near each other, a name that is nobody else's is one
        // person's.
        for name in (0..whose.book.names.len()).filter(|name| !whose.contested.contains(name)) {
            let with = whose.groups_with[name].iter();
            let with: Vec<_> = with
                .map(|at| (whose.book.groups[*at].page, whose.of[*at]))
                .collect();
            for (a, one) in &with {
                let near = |(b, _): &&(i64, usize)| (a - b).abs() <= SILENCE;
                assert!(
                    with.iter().filter(near).all(|(_, other)| one == other),
                    "{pages:?}"
                );
            }
        }

        // The order things are on file, and a passage about other people.
        let mut other = book.clone();
        other.rows.reverse();
        other.said.reverse();
        other = page_of(
            other,
            9_999,
            &[&names("Zed Quill, g Zed, s Mr. Quill"), &names("Ann Quill")],
        );
        let mut others = everybody(&other.whose());
        others.retain(|one| one.iter().all(|(page, _)| *page != 9_999));
        assert_eq!(others, everybody(&whose), "{pages:?}");

        // The order the pages are read in, but for the rule of what is in between.
        let joined = |book: &Book| everybody(&Whose::joined(&book.rows, book.spans(), &book.said));
        let book = book_of(&pages);
        let mut turned = book.clone();
        let end = pages.len() as i64 + 1;
        turned
            .rows
            .iter_mut()
            .for_each(|row| row.chunk_index = end - row.chunk_index);
        turned.said.iter_mut().for_each(|(at, _)| *at = end - *at);
        let back = joined(&turned).into_iter().map(|one| {
            let names = one.into_iter();
            names.map(|(page, name)| (end - page, name)).collect()
        });
        assert_eq!(back.collect::<Set<_>>(), joined(&book), "{pages:?}");
    }
}

/// How many people these names of the pages 1, 2, … are.
fn count(whose: &Whose, names: &[(i64, &str)]) -> usize {
    let all: Set<usize> = names
        .iter()
        .map(|(at, name)| who(whose, *at, name))
        .collect();
    all.len()
}

#[test]
fn a_name_the_passage_leaves_open_goes_to_its_only_holder() {
    let open = |line: &str| {
        let book = book_of(&read(line));
        book.page(9, &[("Mr. Darcy", "Ann")], &["Mr. Darcy = shared. several"])
            .whose()
    };
    let whose = open("s Mr. Darcy, Fitzwilliam Darcy");
    let darcy = who(&whose, 1, "Mr. Darcy");
    assert_eq!(whose.at(1, "Mr. Darcy"), Some((darcy, false)));
    assert_eq!(whose.at(9, "Mr. Darcy"), Some((darcy, true)));
    // Two of that name: neither.
    let whose = open("s Mr. Darcy, Fitzwilliam Darcy / s Mr. Darcy, Old George Darcy");
    let all = [1, 2, 9].map(|at| (at, "Mr. Darcy"));
    assert_eq!(count(&whose, &all), 3);
}

#[test]
fn without_answers_only_equal_names_are_one() {
    let empty = Whose::new(&[], Vec::new(), &[], &[]);
    assert!(empty.at(1, "Ann").is_none() && empty.only("Ann").is_none());

    let ties = [("Darcy", "Ann"), ("Mr. Darcy", "Ann")];
    let book = Book::default().page(1, &ties, &[]).page(900, &ties, &[]);
    let whose = book.whose();
    assert_eq!(count(&whose, &[(1, "Darcy"), (900, "DARCY")]), 1);
    assert_eq!(count(&whose, &[(1, "Darcy"), (1, "Mr. Darcy")]), 2);
    // A name of another passage is nobody here.
    assert!(whose.at(3, "Ann").is_none());
}

#[test]
fn one_answer_wrong_on_both_sides_is_outvoted_by_a_tie() {
    let line = "Matthew Bagnet, g Woolwich / Matthew Bagnet / g Woolwich";
    let all = [(2, "Matthew Bagnet"), (3, "Woolwich")];
    assert_eq!(count(&book_of(&read(line)).whose(), &all), 1);
    let tied = format!("{line} / Matthew Bagnet + g Woolwich");
    assert_eq!(count(&book_of(&read(&tied)).whose(), &all), 2);
}

#[test]
fn a_monk_known_by_two_names_passed_on_is_one() {
    let line = "s 唐僧, s 三藏 / s 三藏 / s 唐僧 / g 玄奘, s 三藏";
    let all = [(1, "唐僧"), (2, "三藏"), (3, "唐僧"), (4, "玄奘")];
    assert_eq!(count(&book_of(&read(line)).whose(), &all), 1);
}

#[test]
fn what_comes_later_says_nothing_to_an_earlier_reader() {
    let mut book = book_of(&read(
        "g Pierre, s Count Bezúkhov / s Count Bezúkhov / Kiríl Bezúkhov, s Count Bezúkhov",
    ));
    let both = [(1, "Pierre"), (2, "Count Bezúkhov")];
    assert_eq!(count(&book.whose(), &both), 2);
    // Cut where the reader is, it is as if the rest had never been read.
    book.rows.retain(|row| row.chunk_index < 3);
    book.said.retain(|(at, _)| *at < 3);
    assert_eq!(count(&book.whose(), &both), 1);
}

#[test]
fn only_says_whose_a_name_is_if_it_is_one_persons() {
    let line = "Henry Dashwood, s Mr. Dashwood / John Dashwood, s Mr. Dashwood";
    let whose = book_of(&read(line)).whose();
    assert_eq!(
        whose.only("Henry Dashwood"),
        Some(who(&whose, 1, "Mr. Dashwood"))
    );
    assert!(whose.only("Mr. Dashwood").is_none() && whose.only("Ann").is_none());
    let names: Vec<_> = whose.names_of(who(&whose, 2, "John Dashwood")).collect();
    assert_eq!(names, ["John Dashwood", "Mr. Dashwood"]);
    assert_eq!(whose.sort_of("John Dashwood"), Some(Sort::Full));

    // One whose name was outvoted has it as well.
    let line = "s Mr. Dashwood, John Dashwood / Henry Dashwood, s Mr. Dashwood + John Dashwood";
    assert!(book_of(&read(line)).whose().only("Mr. Dashwood").is_none());
}

#[test]
fn a_link_joins_what_the_passages_left_open_and_nothing_else() {
    for (line, link, guessed, taught) in [
        // Nobody was asked, or the passages never say it.
        ("Voldemort / Tom Riddle", "Voldemort / Tom Riddle", 1, 1),
        (
            "g Lizzy / Elizabeth Bennet",
            "Lizzy / Elizabeth Bennet",
            1,
            1,
        ),
        // Told apart where both are read. The reader knows better.
        ("寶玉 + 甄寶玉", "寶玉 / 甄寶玉", 2, 2),
        (
            "g Jack, s Moor / g Jack / s Mr. Hale",
            "Jack / Mr. Hale",
            1,
            1,
        ),
        // A title joins no father and son, whoever says so.
        (
            "Henry Dashwood, s Mr. Dashwood / John Dashwood, s Mr. Dashwood",
            "Mr. Dashwood / John Dashwood",
            2,
            2,
        ),
        // Only one of them is read with it, but both have names of their own.
        (
            "Henry Dashwood, s Mr. Dashwood / John Dashwood",
            "Mr. Dashwood / John Dashwood",
            2,
            1,
        ),
        // It could be either of the two.
        (
            "George B. Wilson / George C. Wilson / George Wilson",
            "George Wilson / George B. Wilson",
            2,
            1,
        ),
        ("s Mr. Moor / s Mrs. Moor", "Mr. Moor / Mrs. Moor", 2, 2),
    ] {
        let (a, b) = link.split_once(" / ").unwrap();
        let pages = read(line);
        let has = |name: &str| {
            let page = |page: &Vec<Names>| page.iter().flatten().any(|(one, _)| *one == name);
            pages.iter().position(page).unwrap() as i64 + 1
        };
        let ends = [(has(a), a), (has(b), b)];
        for (is_taught, wanted) in [(false, guessed), (true, taught)] {
            let link = NameLink {
                a: a.into(),
                b: b.into(),
                taught: is_taught,
            };
            let whose = book_of(&pages).linked(&[link]);
            assert_eq!(count(&whose, &ends), wanted, "{line}, taught {is_taught}");
        }
    }
}

#[test]
fn a_guess_joins_nobody_whom_the_book_tells_apart_by_another_name() {
    let link = |taught| NameLink {
        a: "Cathy".into(),
        b: "Catherine Earnshaw".into(),
        taught,
    };
    // Mother and daughter, never tied to each other.
    let rows = [
        ("Mrs. Heathcliff", "Linton"),
        ("Catherine Earnshaw", "Hindley"),
    ];
    let said = [
        "Mrs. Heathcliff = shared. none",
        "Catherine Earnshaw = full. none",
    ];
    let book = book_of(&read("g Cathy, s Mrs. Heathcliff")).page(2, &rows, &said);
    let both = [(1, "Cathy"), (2, "Catherine Earnshaw")];
    assert_eq!(count(&book.linked(&[link(false)]), &both), 2);
    assert_eq!(count(&book.linked(&[link(true)]), &both), 1);
}

#[test]
fn one_side_left_out_leaves_a_name_open_and_two_tell_it_apart() {
    let link = |taught| NameLink {
        a: "Lizzy".into(),
        b: "Elizabeth Bennet".into(),
        taught,
    };
    let rows = [("Lizzy", "Jane"), ("Elizabeth Bennet", "Jane")];
    let one = |said: &str, taught| {
        let lizzy = format!("Lizzy = given. {said}");
        let said = [&*lizzy, "Elizabeth Bennet = full. none"];
        let whose = Book::default()
            .page(1, &rows, &said)
            .linked(&[link(taught)]);
        count(&whose, &[(1, "Lizzy"), (1, "Elizabeth Bennet")])
    };
    assert_eq!(one("Elizabeth Bennet", false), 1);
    assert_eq!(one("none", false), 2);
    assert_eq!(one("none", true), 1);
}

/// A row on each page, so that no page sets two names side by side.
fn tied(rows: &[(&str, &str, &str)]) -> Book {
    let mut book = Book::default();
    for (at, (a, kind, b)) in (1..).zip(rows) {
        let lines = [a, b].map(|name| {
            let sort = match name.split_once(' ') {
                None => "given",
                Some(("Mr." | "Miss" | "Colonel", _)) => "shared",
                Some(_) => "full",
            };
            format!("{name} = {sort}. none")
        });
        book = book.page(at, &[(*a, *b)], &[&*lines[0], &*lines[1]]);
        book.rows.last_mut().unwrap().kind = kind.to_string();
    }
    book
}

#[test]
fn a_full_name_is_the_mr_who_has_the_same_sister_cousin_and_enemy() {
    let mut rows = vec![
        ("Mr. Darcy", "sibling", "Georgiana"),
        ("Mr. Darcy", "relative", "Colonel Fitzwilliam"),
        ("Wickham", "enemy", "Mr. Darcy"),
        ("Fitzwilliam Darcy", "sibling", "Georgiana"),
        ("Fitzwilliam Darcy", "relative", "Colonel Fitzwilliam"),
        ("Fitzwilliam Darcy", "enemy", "Wickham"),
    ];
    let one_of = |book: Book| {
        let whose = book.whose();
        let [mr, full] = ["Mr. Darcy", "Fitzwilliam Darcy"].map(|name| whose.only(name));
        assert!(mr.is_some() && full.is_some());
        mr == full
    };
    let one = |rows: &[(&str, &str, &str)]| one_of(tied(rows));
    assert!(one(&rows));
    // Two of the three are not enough, so nothing shows before the third.
    assert!(!one(&rows[..5]));

    // Without the sorts nobody knows which name is whose own.
    let mut book = tied(&rows);
    book.said.clear();
    assert!(!one_of(book));
    // A page that has both names and says they are two.
    let both = [("Mr. Darcy", "Ann"), ("Fitzwilliam Darcy", "Ann")];
    let two = ["Mr. Darcy = shared. none", "Fitzwilliam Darcy = full. none"];
    assert!(!one_of(tied(&rows).page(9, &both, &two)));
    // Taken for one of several Mr. Darcys, he proves nothing.
    let mut book = tied(&rows);
    let open = |row: &mut (i64, PassageName)| row.1.several = row.0 == 3 && row.1.name != "Wickham";
    book.said.iter_mut().for_each(open);
    assert!(!one_of(book));

    // Brothers have the same family, and a tie of their own.
    rows.push(("Fitzwilliam Darcy", "sibling", "Mr. Darcy"));
    assert!(!one(&rows));
    rows.pop();
    rows[2].1 = "relative";
    rows[5].1 = "relative";
    assert!(!one(&rows));
    rows[2].1 = "enemy";
    rows[5].1 = "enemy";

    // His father: her parent, not her brother. And a parent is not a child.
    rows[3].1 = "parent";
    assert!(!one(&rows));
    rows[0] = ("Georgiana", "parent", "Mr. Darcy");
    assert!(!one(&rows));
    rows[0] = ("Mr. Darcy", "parent", "Georgiana");
    assert!(!one(&rows), "his wife shares their children, not a sister");
    rows[0].1 = "sibling";
    rows[3].1 = "sibling";
    assert!(one(&rows));

    // A cousin who is a friend as well is still kin.
    let mut cousin = rows.clone();
    cousin[2] = ("Mr. Darcy", "sibling", "Anne");
    cousin[5] = ("Fitzwilliam Darcy", "sibling", "Anne");
    for name in ["Mr. Darcy", "Fitzwilliam Darcy"] {
        cousin.push((name, "friend", "Colonel Fitzwilliam"));
    }
    assert!(!one(&cousin));
    // A page without an answer doesn't make a full name one that is passed on,
    // and who it is there can be another man of the family.
    let mut book = tied(&rows);
    let is_mr = |name: &str| name == "Mr. Darcy";
    book.said.retain(|(_, row)| !is_mr(&row.name));
    assert!(!one_of(book));
    let more = [("Tom Darcy", "Ann")];
    assert!(!one_of(tied(&rows).page(9, &more, &[])));
    assert!(!one_of(tied(&rows).page(9, &[("Darcy", "Ann")], &[])));

    // Miss Darcy is nobody's Mr. Another full name is, whatever he has in common.
    rows.push(("Miss Darcy", "friend", "Ann"));
    assert!(one(&rows));
    rows.push(("Henry Darcy", "friend", "Ann"));
    assert!(!one(&rows));
}

#[test]
fn what_is_read_later_never_joins_two_whom_the_pages_before_it_tell_apart() {
    let early = |line| book_of(&read(line)).whose();
    let is_one = |mut whose: Whose, later: &Whose, a: &str, b: &str| {
        whose.join_as_later(later);
        who(&whose, 1, a) == who(&whose, 2, b)
    };
    // "George" and "George Moor", whom a third page calls by both names.
    let pages = "g George / George Moor";
    let later = early("g George / George Moor / George Moor, g George");
    assert!(who(&later, 1, "George") == who(&later, 2, "George Moor"));
    assert!(is_one(early(pages), &later, "George", "George Moor"));
    // Of a later book that tells them apart too, nothing is learned.
    let apart = early("g George / George Moor / George Moor + g George");
    assert!(!is_one(early(pages), &apart, "George", "George Moor"));
    // Names that don't look alike give the story away.
    let pages = "Tom Riddle / Lord Voldemort";
    let later = early("Tom Riddle / Lord Voldemort / Tom Riddle, Lord Voldemort");
    assert!(who(&later, 1, "Tom Riddle") == who(&later, 2, "Lord Voldemort"));
    assert!(!is_one(
        early(pages),
        &later,
        "Tom Riddle",
        "Lord Voldemort"
    ));
    // Two on one page, tied to each other, stay two for who has read only that.
    let taught = NameLink {
        a: "George".into(),
        b: "George Moor".into(),
        taught: true,
    };
    let two = "g George + George Moor / George Moor";
    let one = book_of(&read("g George / George Moor")).linked(&[taught]);
    assert!(who(&one, 1, "George") == who(&one, 2, "George Moor"));
    assert!(!is_one(early(two), &one, "George", "George Moor"));
}
