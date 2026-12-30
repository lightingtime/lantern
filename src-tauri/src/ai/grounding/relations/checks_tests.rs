use super::*;

const PASSAGE: [&str; 2] = [
    "Mr. Bennet had married Miss Gardiner. Their eldest daughter was Jane.\n\
     “My uncle Phillips lives in Meryton,” said Lydia. She laughed, and Kitty with her.",
    "Elizabeth was the sister of Jane.\n\
     Mr. Wickham had been wronged by Darcy, or so the officers said. The Bingleys left.",
];

fn passage(texts: &[&str]) -> Vec<PassageChunk> {
    let chunk = |(index, text): (usize, &&str)| PassageChunk {
        id: format!("c{index}"),
        text: text.to_string(),
    };
    texts.iter().enumerate().map(chunk).collect()
}

fn read(answer: &str) -> Option<Vec<NewRelation>> {
    read_answer(answer, &passage(&PASSAGE), |name| name == "Mrs. Phillips")
}

fn line(kind: &str, a: &str, b: &str, word: &str, by: &str, quote: &str) -> String {
    serde_json::json!({"type": kind, "a": a, "b": b, "word": word, "by": by, "quote": quote})
        .to_string()
}

/// The one row of an answer of one line, if it holds up.
fn one(kind: &str, a: &str, b: &str, word: &str, by: &str, quote: &str) -> Option<NewRelation> {
    let mut rows = read(&line(kind, a, b, word, by, quote)).expect("a readable answer");
    assert!(rows.len() < 2);
    rows.pop()
}

const SISTER: &str = "Elizabeth was the sister of Jane.";

#[test]
fn a_broken_line_loses_one_row() {
    let good = line("sibling", "Elizabeth", "Jane", "sister", "narrator", SISTER);
    let answer = format!("```json\n{good},\n{{\"type\":\"spouse\",\"a\":\"Mr. Ben\n```");
    let rows = read(&answer).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].quote.chunk_id, "c1");
    assert_eq!(rows[0].basis, "stated");
}

#[test]
fn no_relationships_is_an_answer_and_prose_is_not() {
    assert_eq!(read("NONE").map(|rows| rows.len()), Some(0));
    for answer in ["", "I cannot help with that.", "{\"type\":\"spou"] {
        assert!(read(answer).is_none(), "{answer}");
    }
}

#[test]
fn a_quote_the_passage_does_not_have_drops_the_row() {
    assert!(one(
        "sibling",
        "Elizabeth",
        "Jane",
        "sister",
        "",
        "Jane's sister Elizabeth"
    )
    .is_none());
    // Spaces and quotation marks may differ; what is kept is the book's own.
    let quote = "\"My  uncle Phillips lives in Meryton,\" said Lydia.";
    let row = one("relative", "Phillips", "Lydia", "uncle", "Lydia", quote).unwrap();
    assert_eq!(
        &PASSAGE[0][row.quote.bytes],
        "“My uncle Phillips lives in Meryton,” said Lydia."
    );
}

#[test]
fn words_that_come_twice_count_from_the_last_time() {
    let texts = ["Ann loves Bob.", "Ann loves Bob. Ann loves Bob."];
    let answer = line("love", "Ann", "Bob", "loves", "", "Ann loves Bob.");
    let rows = read_answer(&answer, &passage(&texts), |_| false).unwrap();
    assert_eq!(rows[0].quote.chunk_id, "c1");
    assert_eq!(rows[0].quote.bytes, 15..29);
}

#[test]
fn code_decides_what_is_stated_said_or_inferred() {
    let married = "Mr. Bennet had married Miss Gardiner.";
    let basis = |word, by, quote| {
        let row = one("spouse", "Mr. Bennet", "Miss Gardiner", word, by, quote).unwrap();
        (row.basis, row.tie_word, row.said_by)
    };
    let told = |basis: &str, word: &str| (basis.to_string(), word.to_string(), None);
    assert_eq!(
        basis("married", "narrator", married),
        told("stated", "married")
    );
    // A tie word the quote does not have is no tie word.
    assert_eq!(basis("wife", "narrator", married), told("inferred", ""));

    // In quotation marks, whatever the model says about who tells it.
    let uncle = "“My uncle Phillips lives in Meryton,” said Lydia.";
    let said = one("relative", "Phillips", "Lydia", "uncle", "narrator", uncle).unwrap();
    assert_eq!((said.basis.as_str(), said.said_by), ("said", None));
    let said = one("relative", "Phillips", "Lydia", "uncle", "Lydia", uncle).unwrap();
    assert_eq!(said.said_by.as_deref(), Some("Lydia"));
}

#[test]
fn speech_ends_where_its_marks_do() {
    let inside = |text: &str, word: &str| in_speech(text, text.find(word).unwrap());
    assert!(inside("“No,” he said. “She is my aunt.”", "aunt"));
    assert!(!inside("“No,” he said. She was his aunt.", "aunt"));
    assert!(inside("‘Don’t say it: she is my aunt.’", "aunt"));
    assert!(!inside("‘Don’t,’ he said. She was his aunt.", "aunt"));
    assert!(inside("\"No,\" he said. \"She is my aunt.\"", "aunt"));
    assert!(inside("行者道：「我那師父在此。」", "師父"));
    assert!(!inside("行者道：「在此。」師父聽了。", "師父"));
    // An unclosed mark does not reach the next paragraph.
    assert!(!inside("“And so it went.\nShe was his aunt.", "aunt"));
}

#[test]
fn a_name_counts_only_once_the_book_has_printed_it() {
    // Printed only further on in the passage than the quote.
    let eldest = "Their eldest daughter was Jane.";
    assert!(one("parent", "Mr. Wickham", "Jane", "daughter", "", eldest).is_none());
    assert!(one("parent", "Mr. Bennet", "Jane", "daughter", "", eldest).is_some());
    // Printed in an earlier passage.
    assert!(one("sibling", "Mrs. Phillips", "Jane", "", "", SISTER).is_some());
    // A married name from later in the book, although the quote prints a part.
    assert!(one("sibling", "Elizabeth Darcy", "Jane", "sister", "", SISTER).is_none());
    // Not printed so far, and an unknown speaker is not named.
    assert!(one(
        "spouse",
        "Mr. Collins",
        "Miss Gardiner",
        "married",
        "",
        "Mr. Bennet had married Miss Gardiner."
    )
    .is_none());
    let row = one(
        "sibling",
        "Elizabeth",
        "Jane",
        "sister",
        "Georgiana",
        SISTER,
    )
    .unwrap();
    assert_eq!((row.basis.as_str(), row.said_by), ("said", None));
}

#[test]
fn oneself_pronouns_and_groups_are_nobody() {
    let wronged =
        "Mr. Wickham had been wronged by Darcy, or so the officers said. The Bingleys left.";
    for other in [
        "Darcy",
        "He",
        "her father",
        "His sister",
        "the officers",
        "The Bingleys",
        "",
    ] {
        assert!(
            one("enemy", "Darcy", other, "", "", wronged).is_none(),
            "{other}"
        );
    }
    assert!(one("rival", "Darcy", "Mr. Wickham", "", "", wronged).is_none());
    assert!(one("enemy", "Darcy", "Mr. Wickham", "wronged", "", wronged).is_some());

    let text = ["行者與八戒是師兄弟，眾人都曉得。他們走了。"];
    let ask = |b| {
        let answer = line("sibling", "行者", b, "師兄弟", "", text[0]);
        read_answer(&answer, &passage(&text), |_| false)
            .unwrap()
            .len()
    };
    assert_eq!(["八戒", "他們", "眾人", "行者"].map(ask), [1, 0, 0, 0]);
}

#[test]
fn a_tie_told_both_ways_round_is_dropped_and_a_repeat_kept_once() {
    let married = "Mr. Bennet had married Miss Gardiner. Their eldest daughter was Jane.";
    let down = line("parent", "Mr. Bennet", "Jane", "daughter", "", married);
    let up = line("parent", "Jane", "Mr. Bennet", "daughter", "", married);
    let sister = line("sibling", "Elizabeth", "Jane", "sister", "", SISTER);
    let rows = read(&[&*down, &up, &sister, &sister].join("\n")).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].kind, "sibling");
    assert_eq!(read(&down).unwrap().len(), 1);
}

#[test]
fn a_tie_word_inside_another_word_is_not_there() {
    let text = ["Mr. Wilson took Tom home.\nMr. Wilson said, “Tom is my son.”"];
    let ask = |quote| {
        let answer = line("parent", "Mr. Wilson", "Tom", "son", "narrator", quote);
        let mut rows = read_answer(&answer, &passage(&text), |_| false).unwrap();
        let row = rows.pop().unwrap();
        (row.basis, row.tie_word)
    };
    let row = |basis: &str, word: &str| (basis.to_string(), word.to_string());
    assert_eq!(ask("Mr. Wilson took Tom home."), row("inferred", ""));
    assert_eq!(ask("Mr. Wilson said, “Tom is my son.”"), row("said", "son"));
}

#[test]
fn the_prompt_names_the_kinds_that_are_kept_and_no_others() {
    let kinds = PROMPT.split("\n\n").nth(2).unwrap().lines().skip(1);
    let mut asked: Vec<&str> = kinds
        .map(|line| line[2..].split_once(':').unwrap().0)
        .collect();
    let mut kept = [&DIRECTED[..], &UNDIRECTED, &[SAME_PERSON]].concat();
    asked.sort();
    kept.sort();
    assert_eq!(asked, kept);
}
