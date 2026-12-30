use super::*;
use crate::ai::grounding::retrieve::SpoilerCutoff;
use crate::db::Db;

/// A book of ten one-chunk sections, "Chapter 0" to "Chapter 9".
fn library() -> (tempfile::TempDir, Db) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::init(dir.path()).unwrap();
    let conn = db.conn.lock().unwrap();
    conn.execute_batch(
        "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
         VALUES ('b', 'T', 'A', 'books/b.epub', 'reading', 0, 1, 1);
         WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 9)
         INSERT INTO book_chunks (id, book_id, chunk_index, section_index, section_title,
             section_href, text, snippet, token_estimate, created_at)
         SELECT 'c' || i, 'b', i, i, 'Chapter ' || i, 'ch' || i || '.xhtml', 'text', '', 8, 1
         FROM n;",
    )
    .unwrap();
    drop(conn);
    (dir, db)
}

/// `a` is the `kind` of `b`, by `word`, as the text of chunk `at` shows.
fn relate(db: &Db, id: &str, at: i64, basis: &str, (a, kind, b, word): (&str, &str, &str, &str)) {
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO book_relations VALUES (?1, 'b', ?2, ?3, ?4, ?5, NULL, NULL, NULL, ?6,
             'quote of ' || ?1, 'c' || ?7, ?7, ?7, NULL, NULL, 'm', 1, 1)",
        params![id, kind, a, b, word, basis, at],
    )
    .unwrap();
}

/// The passage of chunk `at` uses both names for one person.
fn link(db: &Db, at: i64, a: &str, b: &str) {
    relate(
        db,
        &format!("{a}{b}"),
        at,
        "stated",
        (a, SAME_PERSON, b, ""),
    );
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT OR IGNORE INTO book_relation_passages VALUES ('b', 'p' || ?1, ?1, ?1, ?1, 'done')",
        [at],
    )
    .unwrap();
    let sort = |name: &str| match name.split_once(' ') {
        Some(("Mr." | "Count", _)) => "shared",
        Some(_) => "full",
        None => "given",
    };
    for (name, other, sort) in [(a, "", sort(a)), (a, b, ""), (b, "", sort(b)), (b, a, "")] {
        conn.execute(
            "INSERT OR IGNORE INTO book_passage_names VALUES ('b', 'p' || ?1, ?2, ?3, 0, 0, ?4)",
            params![at, name, other, sort],
        )
        .unwrap();
    }
}

fn change(db: &Db, id: &str, relation: &str, at: i64, status: &str) {
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO book_relation_changes VALUES (?1, ?2, 'b', ?3, 'taken back', NULL, ?4, ?4, NULL, NULL)",
        params![id, relation, status, at],
    )
    .unwrap();
}

fn chunk_4_reads(db: &Db, text: &str) {
    let conn = db.conn.lock().unwrap();
    let sql = "UPDATE book_chunks SET text = ?1 WHERE id = 'c4'";
    conn.execute(sql, [text]).unwrap();
}

/// What somebody sees who has read sections 0 to `section`.
fn after(db: &Db, section: i64) -> PeopleRelations {
    let upto = ReadUpTo::Position(SpoilerCutoff::Section(section));
    people_relations(&db.reader(), "b", upto, false).unwrap()
}

fn shown(found: &PeopleRelations) -> Vec<(&str, &str, &str, &str)> {
    let name = |id: &str| {
        let person = found.people.iter().find(|person| person.id == id);
        person.unwrap().name.as_str()
    };
    let ties = found.relations.iter();
    ties.map(|tie| (name(&tie.a), &*tie.tie_type, name(&tie.b), &*tie.kind))
        .collect()
}

#[test]
fn a_join_later_in_the_book_does_not_show_in_the_rows_before_it() {
    let (_dir, db) = library();
    relate(
        &db,
        "r1",
        1,
        "stated",
        ("Lizzy", "sibling", "Jane", "sister"),
    );
    relate(
        &db,
        "r2",
        2,
        "stated",
        ("Elizabeth Bennet", "friend", "Charlotte", "friend"),
    );
    link(&db, 5, "Elizabeth Bennet", "Lizzy");

    let early = after(&db, 4);
    assert_eq!(
        shown(&early),
        [
            ("Lizzy", "sibling", "Jane", "stated"),
            ("Elizabeth Bennet", "friend", "Charlotte", "stated"),
        ]
    );
    let late = after(&db, 5);
    assert_eq!(late.people.len(), 3);
    // What is open on the screen under either id is found again.
    for person in &early.people[..3] {
        let mut now = late.people.iter();
        assert!(now.any(|joined| joined.names.contains(&person.id)));
    }
    assert_eq!(late.people[0].name, "Elizabeth Bennet");
    assert_eq!(late.relations[1].a, "Lizzy");
}

#[test]
fn nobody_and_nothing_from_further_on_is_there() {
    let (_dir, db) = library();
    relate(&db, "r1", 1, "said", ("Ann", "relative", "Bob", "aunt"));
    relate(&db, "r2", 7, "stated", ("Ann", "parent", "Bob", "mother"));
    relate(&db, "r3", 7, "stated", ("Carl", "enemy", "Bob", "enemy"));
    change(&db, "x", "r1", 7, "false");

    let early = after(&db, 6);
    assert_eq!(shown(&early), [("Ann", "relative", "Bob", "said")]);
    assert_eq!(early.people.len(), 2);
    assert_eq!(early.relations[0].change, None);

    let late = after(&db, 7);
    assert_eq!(late.relations.len(), 3);
    assert_eq!(late.relations[0].change.as_ref().unwrap().status, "false");
    assert_eq!(
        late.relations[0].section_title.as_deref(),
        Some("Chapter 1")
    );
    assert_eq!(late.relations[0].section_href.as_deref(), Some("ch1.xhtml"));
}

#[test]
fn what_the_book_says_twice_is_one_tie_shown_by_the_plainest_words() {
    let (_dir, db) = library();
    relate(&db, "r1", 1, "inferred", ("Ann", "sibling", "Bob", ""));
    relate(&db, "r2", 2, "stated", ("Bob", "sibling", "Ann", "brother"));
    relate(&db, "r3", 3, "said", ("Ann", "sibling", "Bob", "sister"));
    // Which way round matters for these, and which relative it is.
    relate(&db, "r4", 3, "stated", ("Ann", "love", "Carl", "loved"));
    relate(&db, "r5", 3, "stated", ("Carl", "love", "Ann", "loved"));
    relate(&db, "r6", 3, "stated", ("Dora", "relative", "Bob", "aunt"));
    relate(
        &db,
        "r7",
        3,
        "stated",
        ("Dora", "relative", "Bob", "cousin"),
    );

    assert_eq!(after(&db, 1).relations[0].id, "r1");
    let found = after(&db, 9);
    let ids: Vec<&str> = found.relations.iter().map(|tie| &*tie.id).collect();
    assert_eq!(ids, ["r2", "r4", "r5", "r6", "r7"]);
}

#[test]
fn a_tie_taken_back_is_not_shown_as_true_by_an_earlier_repeat() {
    let (_dir, db) = library();
    relate(&db, "r1", 1, "stated", ("Ann", "spouse", "Bob", "wife"));
    relate(&db, "r2", 2, "said", ("Ann", "spouse", "Bob", "wife"));
    relate(&db, "r3", 3, "stated", ("Ann", "spouse", "Bob", "wife"));
    change(&db, "x1", "r2", 4, "doubted");
    change(&db, "x2", "r2", 5, "false");
    relate(&db, "r4", 6, "stated", ("Ann", "spouse", "Bob", "wife"));

    let found = after(&db, 5);
    assert_eq!(found.relations.len(), 1);
    // The last change holds.
    assert_eq!(found.relations[0].change.as_ref().unwrap().status, "false");
    // Said once more after that, it is a tie again.
    let ids: Vec<_> = after(&db, 9).relations.into_iter().map(|t| t.id).collect();
    assert_eq!(ids, ["r2", "r4"]);
}

#[test]
fn within_one_chunk_the_text_decides_what_came_first() {
    let (_dir, db) = library();
    chunk_4_reads(
        &db,
        "quote of r3. quote of r2, but no, taken back! quote of r3",
    );
    relate(&db, "r1", 1, "stated", ("Ann", "spouse", "Bob", "wife"));
    relate(&db, "r2", 4, "stated", ("Ann", "spouse", "Bob", "wife"));
    relate(&db, "r3", 4, "stated", ("Ann", "spouse", "Bob", "wife"));
    change(&db, "x1", "r1", 4, "doubted");
    change(&db, "x2", "r2", 4, "false");

    let found = after(&db, 4).relations;
    let ids: Vec<&str> = found.iter().map(|tie| &*tie.id).collect();
    assert_eq!(ids, ["r2", "r3"]);
    assert_eq!(found[0].change.as_ref().unwrap().status, "false");
}

/// The passage of chunk `at` was asked about `name`, by itself.
fn asked(db: &Db, at: i64, name: &str, several: bool, sort: &str) {
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT OR IGNORE INTO book_relation_passages VALUES ('b', 'p' || ?1, ?1, ?1, ?1, 'done')",
        [at],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO book_passage_names VALUES ('b', 'p' || ?1, ?2, '', ?3, 0, ?4)",
        params![at, name, several, sort],
    )
    .unwrap();
}

#[test]
fn a_tie_of_a_name_two_people_have_counts_once_it_is_said_where_the_name_is_clear() {
    let (_dir, db) = library();
    let said = |id, at, tie| relate(&db, id, at, "said", tie);
    // Wickham talks of Mr. Darcy and of the late Mr. Darcy.
    said("r1", 1, ("Mr. Darcy", "friend", "Bingley", "friend"));
    said("r2", 3, ("Mr. Darcy", "relative", "Wickham", "godfather"));
    said("r3", 3, ("Mr. Darcy", "master", "Wickham", ""));
    said("r4", 3, ("Mr. Darcy", "enemy", "Wickham", ""));
    asked(&db, 1, "Mr. Darcy", false, "shared");
    asked(&db, 3, "Mr. Darcy", true, "shared");
    let friend = ("Mr. Darcy", "friend", "Bingley", "said");
    let enemy = ("Mr. Darcy", "enemy", "Wickham", "said");
    assert_eq!(shown(&after(&db, 4)), [friend]);
    assert_eq!(shown(&whole(&db)), [friend]);
    // Another kin of theirs is no godfather, nor is it the other way round.
    said("r5", 6, ("Mr. Darcy", "relative", "Wickham", "cousin"));
    said("r6", 6, ("Wickham", "master", "Mr. Darcy", ""));
    asked(&db, 6, "Mr. Darcy", false, "shared");
    assert_eq!(shown(&after(&db, 4)), [friend]);
    // What bears it out may stand further on: the words were read here.
    said("r7", 7, ("Wickham", "enemy", "Mr. Darcy", ""));
    assert_eq!(shown(&after(&db, 4)), [friend, enemy]);
    let found = whole(&db);
    let ids: Vec<_> = found.relations.iter().map(|tie| &*tie.id).collect();
    assert_eq!(ids, ["r1", "r4", "r5", "r6"]);
}

#[test]
fn a_tie_is_not_shown_on_a_man_who_turns_out_not_to_be_its_owner() {
    let (_dir, db) = library();
    let stated = |id, at, tie| relate(&db, id, at, "stated", tie);
    link(&db, 1, "Henry Dashwood", "Mr. Dashwood");
    stated("r1", 1, ("Henry Dashwood", "friend", "Ann", "friend"));
    stated("r2", 1, ("Mr. Dashwood", "friend", "Ann", "friend"));
    stated("r3", 3, ("Mr. Dashwood", "enemy", "Watt", ""));
    asked(&db, 3, "Mr. Dashwood", true, "shared");
    stated("r4", 4, ("Mr. Dashwood", "enemy", "Watt", ""));
    asked(&db, 4, "Mr. Dashwood", false, "shared");
    let enemies = |found: &PeopleRelations| {
        let ties = shown(found).into_iter().filter(|tie| tie.1 == "enemy");
        ties.map(|tie| tie.0.to_string()).collect::<Vec<_>>()
    };
    assert_eq!(enemies(&after(&db, 3)), ["Henry Dashwood"]);
    // There is a John Dashwood too, so it may not be Henry's.
    link(&db, 5, "John Dashwood", "Mr. Dashwood");
    stated("r5", 5, ("John Dashwood", "friend", "Bob", "friend"));
    stated("r6", 5, ("Mr. Dashwood", "friend", "Bob", "friend"));
    assert!(enemies(&after(&db, 3)).is_empty());
    assert_eq!(enemies(&whole(&db)), ["Mr. Dashwood"]);
}

#[test]
fn two_who_look_like_one_are_one_as_soon_as_the_rest_of_the_book_says_so() {
    let (_dir, db) = library();
    let stated = |id, at, tie| relate(&db, id, at, "stated", tie);
    let also = |at: i64, name: &str, other: &str| {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO book_passage_names VALUES ('b', 'p' || ?1, ?2, ?3, 0, 0, '')",
            params![at, name, other],
        )
        .unwrap();
    };
    stated("r1", 1, ("Mr. Bingley", "friend", "Mr. Darcy", "friend"));
    stated(
        "r2",
        2,
        ("Miss Bingley", "sibling", "Mr. Bingley", "brother"),
    );
    stated("r3", 3, ("Miss Bingley", "sibling", "Charles", "brother"));
    asked(&db, 1, "Mr. Bingley", false, "shared");
    asked(&db, 2, "Mr. Bingley", false, "shared");
    also(2, "Mr. Bingley", "Charles");
    asked(&db, 3, "Charles", false, "given");
    let bingleys = |found: &PeopleRelations| -> Vec<Vec<String>> {
        let people = found.people.iter();
        let his = people.filter(|p| p.names.iter().any(|n| n == "Mr. Bingley" || n == "Charles"));
        his.map(|person| person.names.clone()).collect()
    };
    // One passage alone says who he is, so far.
    let apart = bingleys(&after(&db, 3));
    assert_eq!(
        apart,
        [vec!["Mr. Bingley"], vec!["Mr. Bingley"], vec!["Charles"]]
    );
    stated("r4", 6, ("Mr. Bingley", "love", "Jane", ""));
    asked(&db, 6, "Mr. Bingley", false, "shared");
    also(6, "Mr. Bingley", "Charles");
    assert_eq!(bingleys(&whole(&db)).len(), 1);
    // That Charles is Mr. Bingley, nobody could guess: it is not told early.
    let found = after(&db, 3);
    assert_eq!(bingleys(&found), [vec!["Mr. Bingley"], vec!["Charles"]]);
    assert_eq!(
        person_of(&found.people, "Mr. Bingley"),
        Some("Mr. Bingley".into())
    );
}

#[test]
fn a_name_that_was_clear_stays_certain_when_a_fuller_one_joins() {
    let (_dir, db) = library();
    let stated = |id, at, tie| relate(&db, id, at, "stated", tie);
    stated("r1", 1, ("Mr. Darcy", "friend", "Ann", "friend"));
    stated("r2", 1, ("Lizzy", "sibling", "Ann", "sister"));
    stated("r3", 3, ("Darcy", "enemy", "Ann", "enemy"));
    link(&db, 2, "Darcy", "Mr. Darcy");
    link(&db, 5, "Fitzwilliam Darcy", "Mr. Darcy");
    link(&db, 5, "Elizabeth", "Lizzy");
    let found = after(&db, 9);
    assert!(found.relations.iter().all(|tie| tie.kind == "stated"));
    assert_eq!(found.relations.len(), 3);
}

#[test]
fn a_change_whose_words_stand_in_an_earlier_chunk_covers_all_of_its_own() {
    let (_dir, db) = library();
    chunk_4_reads(&db, "and quote of r2");
    relate(&db, "r1", 1, "stated", ("Ann", "spouse", "Bob", "wife"));
    relate(&db, "r2", 4, "stated", ("Ann", "spouse", "Bob", "wife"));
    change(&db, "x", "r1", 4, "false");
    let found = after(&db, 4).relations;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].change.as_ref().unwrap().status, "false");
}

#[test]
fn a_repeat_whose_words_stand_before_the_change_does_not_undo_it() {
    let (_dir, db) = library();
    chunk_4_reads(&db, "it was taken back");
    relate(&db, "r1", 1, "stated", ("Ann", "spouse", "Bob", "wife"));
    // Saved at chunk 4, though its words are not there.
    relate(&db, "r2", 4, "inferred", ("Ann", "spouse", "Bob", ""));
    change(&db, "x", "r1", 4, "false");
    let found = after(&db, 4).relations;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].change.as_ref().unwrap().status, "false");
}

#[test]
fn two_names_of_one_person_are_no_tie() {
    let (_dir, db) = library();
    relate(
        &db,
        "r1",
        1,
        "stated",
        ("Lizzy", "same_person", "Eliza", ""),
    );
    let found = after(&db, 9);
    assert!(found.relations.is_empty());
    assert_eq!(found.people.len(), 2);
}

#[test]
fn the_picked_text_is_one_person_or_nobody() {
    let person = |names: &[&str]| Person {
        id: names[0].to_string(),
        name: names[0].to_string(),
        names: names.iter().map(|name| name.to_string()).collect(),
        said_in: Vec::new(),
    };
    let people = [
        person(&["Mr. Wickham"]),
        person(&["Elizabeth Bennet", "Lizzy"]),
        person(&["Jane Bennet"]),
        person(&["Mr. Bennet"]),
        person(&["Mrs. Bennet"]),
        person(&["贾宝玉"]),
    ];
    let of = |picked: &str| person_of(&people, picked);
    assert_eq!(of("lizzy").as_deref(), Some("Elizabeth Bennet"));
    assert_eq!(
        of("Mr.\u{a0}Wickham\u{2019}s").as_deref(),
        Some("Mr. Wickham")
    );
    assert_eq!(of("Wickham").as_deref(), Some("Mr. Wickham"));
    assert_eq!(of("Elizabeth").as_deref(), Some("Elizabeth Bennet"));
    assert_eq!(of("宝玉").as_deref(), Some("贾宝玉"));
    let some = &people[1..4];
    assert_eq!(person_of(some, "Mrs. Bennet"), None);
    // Mr. Bennet is the only one alike, yet not the only Bennet.
    assert_eq!(person_of(some, "Bennet"), None);
    assert_eq!(person_of(some, "Mr. Bennet").as_deref(), Some("Mr. Bennet"));
    let russians = [
        person(&["罗季昂·罗曼诺维奇·拉斯科利尼科夫"]),
        person(&["Captain"]),
    ];
    let of_russians = |picked: &str| person_of(&russians, picked);
    assert_eq!(
        of_russians("罗季昂·罗曼诺维奇"),
        Some(russians[0].id.clone())
    );
    assert_eq!(of_russians("captain").as_deref(), Some("Captain"));
    assert_eq!(of_russians("Colonel"), None);
    // A family name is several people's.
    assert_eq!(of("Bennet"), None);
    assert_eq!(of("Miss Bennet"), None);
    assert_eq!(of("Janet"), None);
    // When it isn't certain, everybody it fits, and nobody when it is or fits none.
    let sisters = ["Elizabeth Bennet", "Jane Bennet"];
    assert_eq!(could_be(&people[1..3], "Bennet"), sisters);
    assert_eq!(could_be(&people[1..2], "Bennet"), sisters[..1]);
    assert_eq!(
        could_be(some, "Bennet"),
        ["Elizabeth Bennet", "Jane Bennet", "Mr. Bennet"]
    );
    assert_eq!(could_be(&people, "Miss Bennet"), sisters);
    assert!(could_be(&people, "Lizzy").is_empty());
    assert!(could_be(&people, "Janet").is_empty());
    let mut twice = [
        person(&["Mr. Bingley", "Bingley"]),
        person(&["Mr. Bingley", "Charles"]),
    ];
    let ids = ["Mr. Bingley (12)", "Mr. Bingley (81)"];
    for (person, id) in twice.iter_mut().zip(ids) {
        person.id = id.to_string();
    }
    for picked in ["Mr. Bingley", "Mr. Bingley\u{2019}s"] {
        assert_eq!(could_be(&twice, picked), ids);
        assert_eq!(person_of(&twice, picked), None);
    }
    assert!(could_be(&twice, "Mr. Bingley (81)").is_empty());
    assert_eq!(of("  "), None);
}

fn names_of(found: &PeopleRelations, name: &str) -> Vec<String> {
    let mut people = found.people.iter();
    let person = people.find(|person| person.names.iter().any(|one| one == name));
    let mut names = person.unwrap().names.clone();
    names.sort();
    names
}

#[test]
fn a_chinese_given_name_is_the_one_person_met_who_has_it() {
    let (_dir, db) = library();
    relate(
        &db,
        "r1",
        1,
        "stated",
        ("賈母", "grandparent", "黛玉", "外孫女"),
    );
    relate(&db, "r2", 2, "stated", ("林黛玉", "friend", "金釧", "友"));
    relate(
        &db,
        "r3",
        3,
        "stated",
        ("王夫人", "master", "金釧兒", "丫鬟"),
    );
    assert_eq!(names_of(&after(&db, 1), "黛玉"), ["黛玉"]);

    let found = after(&db, 3);
    assert_eq!(names_of(&found, "黛玉"), ["林黛玉", "黛玉"]);
    assert_eq!(names_of(&found, "金釧"), ["金釧", "金釧兒"]);
    // By the fuller name, and what the book said plainly stays plain.
    assert_eq!(
        shown(&found)[0],
        ("賈母", "grandparent", "林黛玉", "stated")
    );
}

#[test]
fn a_given_name_two_people_have_is_joined_to_neither_once_both_are_met() {
    let (_dir, db) = library();
    relate(&db, "r1", 1, "stated", ("賈寶玉", "friend", "秦鐘", "友"));
    relate(&db, "r2", 2, "stated", ("寶玉", "friend", "襲人", "友"));
    relate(&db, "r3", 7, "stated", ("甄寶玉", "friend", "賈政", "友"));
    // Nothing of the second one shows before the reader is there.
    assert_eq!(names_of(&after(&db, 6), "寶玉"), ["寶玉", "賈寶玉"]);
    assert_eq!(names_of(&after(&db, 7), "寶玉"), ["寶玉"]);

    // Also when what stands before it is no family name known here.
    let (_dir, db) = library();
    for (id, name) in [("r1", "賈寶玉"), ("r2", "寶玉"), ("r3", "璉寶玉")] {
        relate(&db, id, 1, "stated", (name, "friend", "秦鐘", "友"));
    }
    assert_eq!(names_of(&after(&db, 1), "寶玉"), ["寶玉"]);
}

#[test]
fn people_who_only_look_alike_stay_apart() {
    let (_dir, db) = library();
    for (id, a, b) in [
        // What anybody may be called, and a title before it.
        ("r1", "夫人", "王夫人"),
        ("r2", "二姐", "尤二姐"),
        ("r3", "二奶奶", "璉二奶奶"),
        ("r4", "行者", "孫行者"),
        ("o1", "太醫", "王太醫"),
        ("o2", "太尉", "高太尉"),
        ("o3", "教頭", "林教頭"),
        ("o4", "知府", "王知府"),
        ("o5", "真人", "張真人"),
        ("o6", "押司", "宋押司"),
        ("o7", "经理", "王经理"),
        ("o8", "老板", "王老板"),
        ("o9", "上校", "雷上校"),
        // No family name before it.
        ("r5", "魔王", "混世魔王"),
        ("r6", "葛朗", "老葛朗"),
        // Not in other languages: Mary is not Mary King.
        ("r7", "Jane", "Jane Bennet"),
        ("r8", "Elizabeth Bennet", "Lizzy"),
        ("r9", "Mary", "Mary King"),
    ] {
        // Each beside a third person, so that only the names speak.
        relate(&db, id, 1, "stated", (a, "friend", "某某", "友"));
        relate(
            &db,
            &format!("{id}b"),
            1,
            "stated",
            (b, "friend", "某某", "友"),
        );
    }
    // One who is tied to the other is somebody else.
    relate(&db, "s", 1, "stated", ("李逵", "enemy", "張李逵", "仇"));
    let found = after(&db, 1);
    assert!(found.people.iter().all(|person| person.names.len() == 1));
    assert_eq!(found.people.len(), 39);
}

fn alias(db: &Db, source: &str, canonical: &str, alias: &str) {
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO book_person_aliases (id, book_id, canonical, alias, source, created_at)
         VALUES (?1 || ?2, 'b', ?1, ?2, ?3, 1)",
        params![canonical, alias, source],
    )
    .unwrap();
}

fn whole(db: &Db) -> PeopleRelations {
    people_relations(&db.reader(), "b", ReadUpTo::WholeBook, true).unwrap()
}

#[test]
fn the_alias_table_joins_all_it_knows_only_for_the_whole_book() {
    let (_dir, db) = library();
    for (id, name) in [
        ("r1", "Lizzy"),
        ("r2", "Elizabeth"),
        ("r3", "Riddle"),
        ("r4", "Voldemort"),
        ("r5", "林姑娘"),
        ("r6", "颦兒"),
    ] {
        relate(&db, id, 1, "stated", (name, "friend", "Harry", "friend"));
    }
    alias(&db, "auto", "Elizabeth", "lizzy");
    alias(&db, "auto", "Voldemort", "Riddle");
    // Joined through a name no relationship prints.
    alias(&db, "auto", "林黛玉", "林姑娘");
    alias(&db, "auto", "林黛玉", "颦兒");

    let so_far = after(&db, 1);
    assert_eq!(names_of(&so_far, "Lizzy"), ["Elizabeth", "Lizzy"]);
    assert_eq!(names_of(&so_far, "Riddle"), ["Riddle"]);
    assert_eq!(names_of(&so_far, "颦兒"), ["颦兒"]);

    let whole = whole(&db);
    assert_eq!(names_of(&whole, "Riddle"), ["Riddle", "Voldemort"]);
    assert_eq!(names_of(&whole, "颦兒"), ["林姑娘", "颦兒"]);
    // Both said the same of Harry: one line is left of the two.
    assert_eq!(whole.relations.len(), 3);
}

#[test]
fn an_alias_of_several_people_joins_nobody_unless_the_reader_said_who() {
    let (_dir, db) = library();
    for (id, name) in [("r1", "Miss Bennet"), ("r2", "Jane"), ("r3", "Elizabeth")] {
        relate(&db, id, 1, "stated", (name, "friend", "Darcy", "friend"));
    }
    alias(&db, "auto", "Jane", "Miss Bennet");
    alias(&db, "auto", "Elizabeth", "Miss Bennet");
    assert_eq!(names_of(&whole(&db), "Miss Bennet"), ["Miss Bennet"]);

    let conn = db.conn.lock().unwrap();
    let sql = "UPDATE book_person_aliases SET source = 'user' WHERE canonical = 'Jane'";
    conn.execute(sql, []).unwrap();
    drop(conn);
    // Taught, it counts while reading as well.
    assert_eq!(names_of(&after(&db, 1), "Jane"), ["Jane", "Miss Bennet"]);
}

#[test]
fn the_alias_table_never_makes_one_of_two_who_are_tied_to_each_other() {
    let (_dir, db) = library();
    relate(&db, "r1", 1, "stated", ("Tom", "sibling", "Thomas", "twin"));
    alias(&db, "auto", "Thomas", "Tom");
    assert_eq!(whole(&db).people.len(), 2);
}

#[test]
fn a_name_that_heads_a_group_of_its_own_is_not_the_longer_one_too() {
    let (_dir, db) = library();
    for (id, name) in [
        ("r1", "Catherine"),
        ("r2", "Mrs. Linton"),
        ("r3", "Catherine Linton"),
    ] {
        relate(&db, id, 1, "stated", (name, "friend", "Nelly", "friend"));
    }
    alias(&db, "auto", "Catherine", "Mrs. Linton");
    alias(&db, "auto", "Catherine Linton", "Catherine");
    for found in [whole(&db), after(&db, 1)] {
        assert_eq!(names_of(&found, "Catherine Linton"), ["Catherine Linton"]);
    }
    assert_eq!(
        names_of(&whole(&db), "Catherine"),
        ["Catherine", "Mrs. Linton"]
    );

    // Also when all the table has of the first is another spelling.
    let conn = db.conn.lock().unwrap();
    let sql = "UPDATE book_person_aliases SET alias = 'CATHERINE' WHERE canonical = 'Catherine'";
    conn.execute(sql, []).unwrap();
    drop(conn);
    assert_eq!(names_of(&whole(&db), "Catherine"), ["Catherine"]);
}

#[test]
fn two_spellings_of_one_name_in_the_table_are_one_person() {
    let (_dir, db) = library();
    for (id, name) in [("r1", "O'Brien"), ("r2", "O\u{2019}Brien")] {
        relate(&db, id, 1, "stated", (name, "friend", "Winston", "friend"));
    }
    alias(&db, "auto", "O'Brien", "O\u{2019}Brien");
    assert_eq!(whole(&db).people.len(), 2);
}

#[test]
fn what_the_reader_taught_counts_beside_another_spelling_of_the_same_name() {
    let (_dir, db) = library();
    for (id, name) in [("r1", "Fitz"), ("r2", "Mr. Darcy")] {
        relate(&db, id, 1, "stated", (name, "friend", "Jane", "friend"));
    }
    alias(&db, "auto", "Mr. Darcy", "MR. DARCY");
    alias(&db, "user", "Mr. Darcy", "Fitz");
    assert_eq!(names_of(&after(&db, 1), "Fitz"), ["Fitz", "Mr. Darcy"]);
}

#[test]
fn who_may_see_the_whole_book_gets_all_joins_in_rows_that_stop_earlier() {
    let (_dir, db) = library();
    for (id, name) in [("r1", "Riddle"), ("r2", "Voldemort")] {
        relate(&db, id, 1, "stated", (name, "enemy", "Harry", "enemy"));
    }
    alias(&db, "auto", "Voldemort", "Riddle");
    let upto = ReadUpTo::Position(SpoilerCutoff::Section(1));
    let found = people_relations(&db.reader(), "b", upto, true).unwrap();
    assert_eq!(names_of(&found, "Riddle"), ["Riddle", "Voldemort"]);
}

#[test]
fn a_reader_inside_a_passage_sees_no_join_from_it() {
    let (_dir, db) = library();
    let enemy = |id, at, name| relate(&db, id, at, "stated", (name, "enemy", "Harry", "enemy"));
    enemy("r1", 1, "Riddle");
    enemy("r2", 4, "Voldemort");
    enemy("r3", 4, "Riddle");
    let conn = db.conn.lock().unwrap();
    // A passage of the chunks 4 to 6 says who Riddle is.
    conn.execute_batch(
        "INSERT INTO book_relation_passages VALUES ('b', 'p', 4, 4, 6, 'done');
         INSERT INTO book_passage_names VALUES
             ('b', 'p', 'Voldemort', '', 0, 4, 'full'), ('b', 'p', 'Voldemort', 'Riddle', 0, 1, ''),
             ('b', 'p', 'Riddle', '', 0, 1, 'shared'), ('b', 'p', 'Riddle', 'Voldemort', 0, 4, '');",
    )
    .unwrap();
    drop(conn);
    for section in [1, 4, 5] {
        let found = after(&db, section);
        assert_eq!(names_of(&found, "Riddle"), ["Riddle"]);
        assert!(found
            .people
            .iter()
            .all(|person| person.name != "Voldemort" || section > 1));
    }
    assert_eq!(names_of(&after(&db, 6), "Riddle"), ["Riddle", "Voldemort"]);
}

#[test]
fn two_people_of_one_name_are_two_boxes_and_two_ids() {
    let (_dir, db) = library();
    let friend = |id, at, name| relate(&db, id, at, "stated", ("Ann", "friend", name, "friend"));
    friend("r0", 1, "Dora");
    friend("r1", 3, "Bob");
    link(&db, 3, "Ann", "Ann Hale");
    friend("r2", 5, "Carl");
    link(&db, 5, "Ann", "Ann Moor");
    let found = after(&db, 5);
    let mut ids: Vec<_> = found.people.iter().map(|person| &person.id).collect();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), found.people.len());
    // "Ann" is both, so it is the id of neither, nor of one read by it alone.
    let of = |id: &str| &found.relations.iter().find(|tie| tie.id == id).unwrap().a;
    assert_eq!(
        [of("r0"), of("r1"), of("r2")],
        ["Ann (1)", "Ann Hale", "Ann Moor"]
    );
    assert_eq!(person_of(&found.people, "Ann"), None);

    // A passage from before comes in: another id, and the one from before,
    // which a card can still be open under, means the same one.
    friend("r3", 0, "Dora");
    let found = after(&db, 5);
    let of = |id: &str| person_of(&found.people, id);
    assert_eq!(of("Ann (1)").as_deref(), Some("Ann (0)"));
    assert_eq!(of("Ann (3)").as_deref(), Some("Ann Hale"));
    assert_eq!(of("Ann (4)"), None);
}

#[test]
fn the_name_shown_is_a_full_one_or_what_they_are_called_most() {
    let (_dir, db) = library();
    let friend = |id, at, name| relate(&db, id, at, "stated", (name, "friend", "Watt", "friend"));
    link(&db, 1, "Count Rostov", "Ilya Rostov");
    friend("r1", 2, "Count Rostov");
    friend("r2", 3, "Count Rostov");
    link(&db, 4, "Fitz", "Mr. Darcy");
    friend("r3", 5, "Mr. Darcy");
    let people = after(&db, 9).people;
    let names: Vec<_> = people.iter().map(|person| &*person.name).collect();
    assert_eq!(names, ["Ilya Rostov", "Watt", "Mr. Darcy"]);
}
