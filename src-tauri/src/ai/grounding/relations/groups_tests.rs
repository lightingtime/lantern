use super::*;

/// `a` and `b` as friends in a chunk.
pub(in super::super) fn row(a: &str, b: &str, at: i64) -> Relation {
    Relation {
        kind: "friend".into(),
        a_printed: a.into(),
        b_printed: b.into(),
        chunk_index: at,
        ..Relation::default()
    }
}

/// A book put together passage by passage, a chunk each.
#[derive(Default, Clone)]
pub(in super::super) struct Book {
    pub(in super::super) rows: Vec<Relation>,
    pub(in super::super) said: Vec<(i64, PassageName)>,
}

impl Book {
    /// `ties` are rows between two names. Each answer is a line as the model
    /// writes it: "Darcy = shared. Mr. Darcy | Fitz", "several" for a name of
    /// two people, "none" for no other.
    pub(in super::super) fn page(mut self, at: i64, ties: &[(&str, &str)], said: &[&str]) -> Self {
        self.rows.extend(ties.iter().map(|(a, b)| row(a, b, at)));
        for line in said {
            let (name, rest) = line.split_once(" = ").unwrap();
            let (sort, others) = rest.split_once(". ").unwrap();
            let mut add = |other: &str, sort: &str| {
                let row = PassageName {
                    name: name.to_string(),
                    other_name: other.to_string(),
                    sort: sort.to_string(),
                    several: other.is_empty() && others == "several",
                    since_chunk: 0,
                };
                self.said.push((at, row));
            };
            add("", sort);
            let named = |other: &&str| !["none", "several"].contains(other);
            others
                .split(" | ")
                .filter(named)
                .for_each(|other| add(other, ""));
        }
        self
    }

    pub(in super::super) fn spans(&self) -> Vec<(i64, i64)> {
        let at: BTreeSet<i64> = self.rows.iter().map(|row| row.chunk_index).collect();
        at.into_iter().map(|at| (at, at)).collect()
    }

    fn read(&self) -> Groups {
        Groups::new(&self.rows, self.spans(), &self.said)
    }
}

/// The names of the passage at `at` that go together, "Darcy+Mr. Darcy".
fn together(book: &Book, at: i64) -> String {
    let read = book.read();
    let text = |name: &Name| read.names[*name].spellings.first().unwrap().clone();
    let mut groups = Vec::new();
    for group in &read.groups {
        if group.page == at && group.names.len() > 1 {
            groups.push(group.names.iter().map(text).collect::<Vec<_>>().join("+"));
        }
    }
    groups.join(", ")
}

fn one_page(ties: &[(&str, &str)], said: &[&str]) -> String {
    together(&Book::default().page(1, ties, said), 1)
}

#[test]
fn more_than_half_of_the_passages_decide_what_sort_a_name_is() {
    let read = |sorts: &[&str]| {
        let mut book = Book::default();
        for (at, sort) in (1..).zip(sorts) {
            book = book.page(at, &[("Ann", "Bob")], &[&format!("Ann = {sort}. none")]);
        }
        let read = book.read();
        let ann = &read.names[read.find("Ann").unwrap()];
        (ann.sort, ann.votes)
    };
    assert_eq!(read(&["given"]), (Sort::Given, 1));
    assert_eq!(read(&["full", "full", "shared"]), (Sort::Full, 3));
    // Full or given is at least given.
    assert_eq!(read(&["full", "given", "shared"]), (Sort::Given, 3));
    // A tie, and no answer at all.
    assert_eq!(read(&["given", "shared"]), (Sort::Shared, 2));
    assert_eq!(read(&["", ""]), (Sort::Shared, 0));
    // An empty one is no vote.
    assert_eq!(read(&["", "given", ""]), (Sort::Given, 1));
}

#[test]
fn one_name_in_two_spellings_is_one() {
    let ties = [("Mr. O’Hara", "Ann"), ("mr. O'Hara", "Mr. O’Hara")];
    let read = Book::default().page(1, &ties, &[]).read();
    let name = &read.names[read.find("MR O'Hara").unwrap()];
    assert_eq!(name.spellings.len(), 2);
    let all = (read.names.len(), read.groups.len(), read.ties.len());
    assert_eq!(all, (2, 2, 1));
    // In print since the earliest, in whatever order the answers are on file.
    let mut book = Book::default().page(
        9,
        &ties,
        &["Mr. O’Hara = shared. none", "mr. O'Hara = given. none"],
    );
    book.said[1].1.since_chunk = 5;
    for _ in 0..2 {
        book.said.reverse();
        assert_eq!(book.read().groups[1].since, HashMap::from([(1, 0)]));
    }
}

#[test]
fn two_names_asked_about_are_one_only_when_both_say_so() {
    let ties = [("Lizzy", "Jane"), ("Elizabeth", "Jane")];
    let says = |back: &str| {
        let back = format!("Elizabeth = given. {back}");
        let said = ["Lizzy = given. Elizabeth", &back, "Jane = given. none"];
        one_page(&ties, &said)
    };
    assert_eq!(says("Lizzy"), "Elizabeth+Lizzy");
    assert_eq!(says("none"), "");
    assert_eq!(says("several"), "");
}

#[test]
fn the_rest_of_the_book_can_outvote_a_passage() {
    let ties = [("Matthew Bagnet", "Lignum"), ("Woolwich", "Lignum")];
    let slip = [
        "Matthew Bagnet = full. Woolwich",
        "Woolwich = given. Matthew Bagnet",
    ];
    let book = Book::default().page(1, &ties, &slip);
    assert_eq!(together(&book, 1), "Matthew Bagnet+Woolwich");
    let two = ["Matthew Bagnet = full. none", "Woolwich = given. none"];
    assert_eq!(together(&book.clone().page(2, &ties, &two), 1), "");
    // A tie between them tells them apart too, without any answer.
    let tied = book.page(2, &[("Matthew Bagnet", "Woolwich")], &[]);
    assert_eq!(together(&tied, 1), "");
}

#[test]
fn a_name_nobody_asked_about_needs_a_second_passage_or_the_family_name() {
    let ann = [("Mr. Moor", "Ann")];
    let says = |other: &str| [format!("Mr. Moor = shared. {other}")];
    let page = |book: Book, at, other: &str| book.page(at, &ann, &[&says(other)[0]]);
    // Only this passage prints "Tom" at all.
    let only = page(Book::default(), 1, "Tom");
    assert_eq!(together(&only, 1), "Mr. Moor+Tom");
    // Tom is in a row elsewhere, so the book was asked about him.
    let known = |name: &str| Book::default().page(5, &[(name, "Bob")], &[]);
    assert_eq!(together(&page(known("Tom"), 1, "Tom"), 1), "");
    let twice = page(page(known("Tom"), 1, "Tom"), 2, "Tom");
    assert_eq!(together(&twice, 1), "Mr. Moor+Tom");
    let family = page(known("Tom Moor"), 1, "Tom Moor");
    assert_eq!(together(&family, 1), "Mr. Moor+Tom Moor");
}

#[test]
fn a_name_two_of_them_are_said_to_have_tells_nothing() {
    let ties = [("Tom Wilson", "Jane"), ("John Wilson", "Jane")];
    let said = ["Tom Wilson = full. Wilson", "John Wilson = full. Wilson"];
    assert_eq!(one_page(&ties, &said), "");
    // Nor does a given name that another given name of theirs doesn't confirm.
    let ties = [("Tom", "Jane"), ("Mr. Moor", "Jane")];
    let page = |tom| {
        let said = ["Mr. Moor = shared. Tom | Jack", tom];
        let book = Book::default().page(5, &[("Jack", "Ann")], &["Jack = given. none"]);
        together(&book.page(1, &ties, &said).page(2, &ties, &said), 1)
    };
    assert_eq!(page("Tom = given. Mr. Moor"), "Mr. Moor+Tom");
    assert_eq!(page("Tom = given. Mr. Moor | Jack"), "Jack+Mr. Moor+Tom");
}

#[test]
fn an_answer_makes_no_one_of_a_man_and_a_woman_or_of_two_who_are_tied() {
    let ties = ["Mr. Wilson", "Wilson", "Mrs. Wilson"].map(|name| (name, "Tom"));
    let said = [
        "Mr. Wilson = shared. Wilson",
        "Wilson = shared. Mr. Wilson | Mrs. Wilson",
        "Mrs. Wilson = shared. Wilson",
    ];
    assert_eq!(one_page(&ties, &said), "Mr. Wilson+Wilson");

    let ties = [("Henry", "John"), ("Mr. Dashwood", "Ann")];
    let said = [
        "Henry = given. Mr. Dashwood",
        "Mr. Dashwood = shared. Henry | John",
        "John = given. Mr. Dashwood",
    ];
    assert_eq!(one_page(&ties, &said), "Henry+Mr. Dashwood");
}

#[test]
fn a_group_knows_its_passage_and_what_is_left_open_there() {
    let spans = vec![(5, 9), (0, 4)];
    let book = Book::default().page(9, &[], &["Mr. Darcy = shared. several"]);
    let rows: Vec<_> = [2, 7].map(|at| row("Mr. Darcy", "Jane", at)).into();
    let read = Groups::new(&rows, spans, &book.said);
    let darcy = read.find("Mr. Darcy").unwrap();
    let pages = [0, 4, 5, 9, 12].map(|at| read.page_of(at));
    assert_eq!(pages, [4, 4, 9, 9, 12]);
    assert_eq!(read.several, BTreeSet::from([(9, darcy)]));
    let since = |page| read.groups[read.at[&(page, darcy)]].since[&darcy];
    // Without an answer, since the passage itself.
    assert_eq!((since(4), since(9)), (4, 0));
}
