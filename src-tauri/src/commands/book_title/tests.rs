use super::*;
use tempfile::TempDir;

use crate::sync::events::Event;

/// A sure first answer that gives each piece the kind at its place.
fn sorted(kinds: &[&str]) -> String {
    let pieces: Vec<_> = kinds
        .iter()
        .enumerate()
        .map(|(index, kind)| json!({ "n": index + 1, "kind": kind }))
        .collect();
    json!({ "called": "", "pieces": pieces, "sure": true }).to_string()
}

fn proposed(title: &str, kinds: &[&str]) -> Option<String> {
    propose(title, &sorted(kinds))
        .unwrap()
        .map(|proposal| proposal.title)
}

#[test]
fn removed_pieces_take_only_their_own_brackets_and_separators_with_them() {
    for (old, kinds, new) in [
        ("人类简史：从动物到上帝", "name describes", "人类简史"),
        (
            "【豆瓣9.4高分】活着（余华代表作，畅销2000万册）",
            "praise name praise praise",
            "活着",
        ),
        ("活着（插图，必读）", "name apart praise", "活着（插图）"),
        ("活着（必读，插图）", "name praise apart", "活着（插图）"),
        ("追风筝的人 全球畅销小说", "name praise", "追风筝的人"),
        ("读客经典文库：月亮与六便士", "label name", "月亮与六便士"),
        ("《小王子》：写给大人的童话", "name describes", "小王子"),
        (
            "《红楼梦》导读（必读经典）",
            "name apart praise",
            "《红楼梦》导读",
        ),
        (
            "明朝那些事儿（畅销千万册）第1部",
            "name praise apart",
            "明朝那些事儿 第1部",
        ),
        (
            "冰与火之歌（卷一）：权力的游戏（HBO热播剧原著）",
            "name apart apart praise",
            "冰与火之歌（卷一）：权力的游戏",
        ),
        ("甲——必读——乙", "name praise apart", "甲——乙"),
        ("自私的基因 [英]理查德·道金斯", "name author", "自私的基因"),
        (
            "遥远的救世主（电视剧《天道》原著小说）",
            "name praise",
            "遥远的救世主",
        ),
        ("好好说话-马薇薇", "name author", "好好说话"),
        ("活着_余华_", "name author", "活着"),
        (
            "[Z-Library] Emma - Jane Austen",
            "label name author",
            "Emma",
        ),
        ("Dune (Now a Major Motion Picture)", "name praise", "Dune"),
        (
            "Dune : Bestseller : Messiah",
            "name praise apart",
            "Dune : Messiah",
        ),
    ] {
        let kinds: Vec<&str> = kinds.split(' ').collect();
        assert_eq!(proposed(old, &kinds).as_deref(), Some(new), "{old}");
    }
}

/// Whatever a model picks, the rest stays as it was, in order.
#[test]
fn any_choice_of_pieces_keeps_the_others_whole() {
    for title in [
        "【豆瓣9.4高分】活着（余华代表作，畅销2000万册）",
        "冰与火之歌（卷一）：权力的游戏（HBO热播剧原著）",
        "[Z-Library] Emma: A Novel - Jane Austen",
        "甲】乙（丙：丁]戊——己，，庚（",
        "：（甲）《乙》 - ",
        "某书（精装，全）余华著",
        "活着_余华_",
        "活着——余华——",
        "",
    ] {
        let all = pieces(title);
        for choice in 0u32..1 << all.len() {
            let is_gone = |index: &usize| choice >> index & 1 == 1;
            let gone: Vec<usize> = (0..all.len()).filter(is_gone).collect();
            let Some(new) = without(title, &gone) else {
                continue;
            };
            let kept = (0..all.len()).filter(|index| !is_gone(index));
            let kept: Vec<&str> = kept.map(|index| all[index]).collect();
            assert_eq!(pieces(&new), kept, "{title} without {gone:?}");
            assert!(is_balanced(&new), "{title} -> {new}");
            let loose = |c: char| c.is_whitespace() || LOOSE.contains(c);
            assert!(!new.starts_with(loose) && !new.ends_with(loose), "{new}");
        }
    }
}

#[test]
fn an_unsure_or_unreadable_first_answer_changes_nothing() {
    let old = "河边：一个夏天的故事";
    assert_eq!(
        proposed(old, &["name", "describes"]).as_deref(),
        Some("河边")
    );
    let ask = |reply: &str| propose(old, reply);
    for reply in [
        sorted(&["name", "describes"]).replace("true", "false"),
        sorted(&["name", "name"]),
        sorted(&["name", "slogan"]),
        sorted(&["praise", "describes"]),
        sorted(&["apart", "describes"]),
    ] {
        assert_eq!(ask(&reply).unwrap(), None, "{reply}");
    }
    // No answer at all: worth asking again.
    for reply in [
        sorted(&["name", "describes"]).replace(r#","sure":true"#, ""),
        sorted(&["name", "describes"]).replace(r#""n":2"#, r#""n":3"#),
        sorted(&["name"]),
        sorted(&["name", "describes", "praise"]),
        "抱歉，我无法处理".into(),
        "} {".into(),
        String::new(),
    ] {
        assert!(ask(&reply).is_err(), "{reply}");
    }
    let fenced = format!("```json\n{}\n```", sorted(&["name", "describes"]));
    assert!(ask(&fenced).unwrap().is_some());
    // A number alone names nothing.
    assert_eq!(
        proposed("2001: A Space Odyssey", &["name", "describes"]),
        None
    );
}

#[test]
fn a_volume_or_an_edition_is_never_removed() {
    for title in [
        "三体（第二部）",
        "平凡的世界（全三册）",
        "白鹿原 上",
        "静静的顿河：下册",
        "静静的顿河（卷上）",
        "冰与火之歌：卷一",
        "算法导论（原书第3版）",
        "围城（修订版）",
        "围城（全新修订版权威译本）",
        "鬼吹灯（二）",
        "鬼吹灯（Ⅱ）",
        "鬼吹灯（２）",
        "某某传说：勇者归来 2",
        "Dune: Part Two",
        "Foundation (Vol.2)",
        "Clean Code: Second Edition",
        "Henry VI: Part II",
        "Kiss Her Goodbye (Hard Case Crime #8)",
    ] {
        let last = pieces(title).pop().unwrap();
        assert!(is_numbered(last), "{title}");
        let mut kinds = vec!["name"; pieces(title).len()];
        *kinds.last_mut().unwrap() = "describes";
        assert_eq!(proposed(title, &kinds), None, "{title}");
    }
    for praise in [
        "豆瓣9.5",
        "畅销2000万册",
        "作家出版社",
        "The No. 1 Bestseller",
    ] {
        assert!(!is_numbered(praise), "{praise}");
    }
}

#[test]
fn the_second_answer_must_clear_every_removed_piece() {
    let title = "活着（余华代表作，畅销2000万册）";
    let proposal = propose(title, &sorted(&["name", "praise", "praise"]))
        .unwrap()
        .unwrap();
    assert_eq!(proposal.removed, ["余华代表作", "畅销2000万册"]);
    let yes = r#"{"others":[],"answers":[{"n":1,"apart":false},{"n":2,"apart":false}]}"#;
    assert!(confirms(&proposal, yes).unwrap());
    let one_no = yes.replace(r#""n":2,"apart":false"#, r#""n":2,"apart":true"#);
    assert!(!confirms(&proposal, &one_no).unwrap());
    for reply in [
        yes.replace(r#",{"n":2,"apart":false}"#, ""),
        yes.replace(r#""n":2"#, r#""n":1"#),
        yes.replace(r#""n":2,"apart":false"#, r#""n":2"#),
        r#"{"answers":[]}"#.into(),
        "false".into(),
        String::new(),
    ] {
        assert!(confirms(&proposal, &reply).is_err(), "{reply}");
    }
}

#[test]
fn a_title_with_nothing_to_lose_is_one_piece() {
    for title in [
        "Eat, Pray, Love",
        "Spider-Man",
        "Catch-22",
        "3:10 to Yuma",
        "福尔摩斯·血字的研究",
    ] {
        assert_eq!(pieces(title), [title]);
    }
    assert_eq!(pieces("长安十二时辰（上）电视剧原著").len(), 3);
    assert_eq!(unwrapped("《宿命》"), Some("宿命"));
    assert_eq!(unwrapped("《红楼梦》与《金瓶梅》"), None);
}

fn shelf(books: &[(&str, &str)]) -> (TempDir, Db, SyncWriter) {
    let dir = TempDir::new().unwrap();
    let db = Db::init(dir.path()).unwrap();
    {
        let conn = db.conn.lock().unwrap();
        for (id, title) in books {
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, format, status, created_at, updated_at, updated_by_device)
                 VALUES (?1, ?2, '', ?3, 'epub', 'unread', 1, 2, 'dev-A')",
                params![id, title, format!("books/{id}.epub")],
            )
            .unwrap();
        }
    }
    let sync = SyncWriter::new("dev-A".to_string());
    sync.set_should_queue(true);
    (dir, db, sync)
}

fn titles(db: &Db, id: &str) -> (String, Option<String>) {
    db.reader()
        .query_row(
            "SELECT title, original_title FROM books WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap()
}

#[test]
fn a_change_keeps_the_old_title_and_is_sent_to_other_devices_once() {
    let (_dir, db, sync) = shelf(&[("b1", "活着【必读】")]);
    assert!(replace_title(&db, &sync, "b1", "活着【必读】", "活着").unwrap());
    assert_eq!(
        titles(&db, "b1"),
        ("活着".into(), Some("活着【必读】".into()))
    );
    let events: Vec<String> = {
        let conn = db.reader();
        let mut statement = conn
            .prepare("SELECT body_json FROM _pending_publish")
            .unwrap();
        let rows = statement.query_map([], |row| row.get(0)).unwrap();
        rows.map(Result::unwrap).collect()
    };
    assert_eq!(events.len(), 1);
    assert!(events[0].contains("活着") && !events[0].contains("必读"));

    let original = |id: &str| original_title(&db.reader(), id).unwrap();
    assert_eq!(original("b1").as_deref(), Some("活着【必读】"));

    // The reader puts the old title back: it is theirs now.
    super::super::books::do_update_book("b1", Some("活着【必读】"), None, None, None, &db, &sync)
        .unwrap();
    assert!(untouched_clock(&db.reader(), "b1").unwrap().is_none());
    assert!(!replace_title(&db, &sync, "b1", "活着【必读】", "活着").unwrap());
    assert_eq!(titles(&db, "b1").0, "活着【必读】");
    assert_eq!(original("b1"), None);
    // Spaces a file had around its title make no other title.
    let set = |value: &str| {
        let conn = db.conn.lock().unwrap();
        conn.execute("UPDATE books SET original_title = ?1", [value])
            .unwrap();
    };
    set(" 活着【必读】 ");
    assert_eq!(original("b1"), None);
    set(" 活着 ");
    assert_eq!(original("b1").as_deref(), Some("活着"));
    set("  ");
    assert_eq!(original("b1"), None);
}

#[test]
fn a_title_edited_by_hand_or_while_waiting_is_left_alone() {
    let (_dir, db, sync) = shelf(&[("b1", "活着【必读】")]);
    super::super::books::do_update_book("b1", Some("我的活着：旧书"), None, None, None, &db, &sync)
        .unwrap();
    assert!(!replace_title(&db, &sync, "b1", "活着【必读】", "活着").unwrap());
    assert_eq!(titles(&db, "b1"), ("我的活着：旧书".into(), None));
}

#[test]
fn other_edits_do_not_count_as_a_title_edit() {
    let (_dir, db, sync) = shelf(&[("b1", "活着【必读】")]);
    super::super::books::do_update_book(
        "b1",
        None,
        None,
        Some("小说"),
        Some("reading"),
        &db,
        &sync,
    )
    .unwrap();
    assert!(untouched_clock(&db.reader(), "b1").unwrap().is_some());
}

#[test]
fn a_name_another_book_has_is_not_taken_but_a_second_copy_may_share_it() {
    let (_dir, db, sync) = shelf(&[
        ("a", "人类简史：从动物到上帝"),
        ("c", "人类简史：从动物到上帝"),
        ("d", "三体【必读】"),
        ("e", "三体：死神永生"),
        ("f", "未命名：必读"),
    ]);
    let replace = |id: &str, new: &str| {
        let old = titles(&db, id).0;
        replace_title(&db, &sync, id, &old, new).unwrap()
    };
    assert!(replace("a", "人类简史"));
    assert!(replace("c", "人类简史"));
    // One book of a series on the shelf keeps the bare name from the others.
    assert!(!replace("d", "三体"));
    // A name the shelf treats as no name at all.
    assert!(!replace("f", "未命名"));
}

/// Migration 077 gave every field of an older book the row's clock, so an
/// edit from before it, here or on another device, looks like no edit.
#[test]
fn a_book_whose_clocks_do_not_date_from_its_import_is_left_alone() {
    let (_dir, db, _sync) = shelf(&[("b1", "活着【必读】")]);
    let untouched = |original: Option<&str>, clock: i64| {
        let conn = db.conn.lock().unwrap();
        conn.execute("UPDATE book_field_clocks SET updated_at = ?1", [clock])
            .unwrap();
        conn.execute("UPDATE books SET original_title = ?1", [original])
            .unwrap();
        untouched_clock(&conn, "b1").unwrap().is_some()
    };
    let (soon, late) = (1_000, 10 * IMPORT_MS);
    for original in [Some("活着【必读】"), None] {
        assert!(untouched(original, soon));
        assert!(!untouched(original, late));
    }
    assert!(!untouched(Some("活着"), soon));
}

/// Move the clocks of `shelf`'s books away from their import, as migration 077
/// left those of a book it found.
fn make_old(db: &Db) {
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "UPDATE book_field_clocks SET updated_at = ?1",
        [10 * IMPORT_MS],
    )
    .unwrap();
}

#[test]
fn a_suggestion_is_offered_until_the_title_is_written() {
    let (_dir, db, sync) = shelf(&[("b1", "活着【必读】"), ("b2", "围城【必读】")]);
    make_old(&db);
    let offered = |id: &str| suggested_title(&db.reader(), id).unwrap();
    let save = |id: &str, title: &str, short: &str| {
        let (title, short) = (title.to_string(), short.to_string());
        save_suggestion(&db, id, &Suggestion { title, short }).unwrap();
    };
    let write = |id: &str, title: &str| {
        super::super::books::do_update_book(id, Some(title), None, None, None, &db, &sync).unwrap()
    };
    assert_eq!(offered("b1"), None);
    save("b1", "活着【必读】", "活着");
    save("b2", "围城【必读】", "围城");
    assert_eq!(offered("b1").as_deref(), Some("活着"));
    assert_eq!(titles(&db, "b1"), ("活着【必读】".into(), None));

    // Another book has taken the short name since.
    write("b2", "活着");
    assert_eq!(offered("b1"), None);
    write("b2", "围城");
    assert_eq!(offered("b1").as_deref(), Some("活着"));
    assert_eq!(offered("b2"), None);

    assert_eq!(titles(&db, "b2").1, None, "another title keeps nothing");

    // Used: the long title can be put back, and then the reader has decided.
    write("b1", "活着");
    assert_eq!(offered("b1"), None);
    let original = original_title(&db.reader(), "b1").unwrap();
    assert_eq!(original.as_deref(), Some("活着【必读】"));
    write("b1", "活着【必读】");
    assert_eq!(offered("b1"), None);
}

#[test]
fn a_suggestion_stays_on_this_device_and_goes_with_its_book() {
    assert!(!crate::sync::events::is_syncable_setting(
        false,
        &suggestion_key("b1")
    ));
    let (_dir, db, sync) = shelf(&[("b1", "活着【必读】")]);
    let made = Suggestion {
        title: "活着【必读】".into(),
        short: "活着".into(),
    };
    save_suggestion(&db, "b1", &made).unwrap();
    assert_eq!(
        read_suggestion(&db.reader(), "b1").unwrap(),
        Some(made.clone())
    );
    super::super::books::do_delete_book_with_note_policy("b1", false, &db, &sync).unwrap();
    assert_eq!(read_suggestion(&db.reader(), "b1").unwrap(), None);
    // The model answered after the book was gone.
    save_suggestion(&db, "b1", &made).unwrap();
    assert_eq!(read_suggestion(&db.reader(), "b1").unwrap(), None);
}

#[test]
fn an_edit_made_elsewhere_before_the_cleaning_wins_whenever_it_arrives() {
    let old = "活着【必读】";
    let (_dir_a, cleaned, sync) = shelf(&[("b1", old)]);
    let (_dir_b, edited, _) = shelf(&[("b1", old)]);
    assert!(replace_title(&cleaned, &sync, "b1", old, "活着").unwrap());
    let (ts, body): (i64, String) = cleaned
        .reader()
        .query_row("SELECT ts, body_json FROM _pending_publish", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    let event = |ts: i64, device: &str, body: EventBody| Event {
        id: ulid::Ulid::new().to_string(),
        ts,
        device: device.into(),
        v: 1,
        extra: serde_json::Map::new(),
        body,
    };
    let cleaning = event(ts, "dev-A", serde_json::from_str(&body).unwrap());
    // Made on dev-B long before dev-A cleaned the title, but not yet sent.
    let edit = event(
        1_000,
        "dev-B",
        EventBody::BookMetadataSet {
            book: "b1".into(),
            field: "title".into(),
            value: "我的活着".into(),
        },
    );
    for (db, events) in [(&cleaned, vec![&edit]), (&edited, vec![&edit, &cleaning])] {
        let conn = db.conn.lock().unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        for event in events {
            crate::sync::merge::apply_event(&tx, event).unwrap();
        }
        tx.commit().unwrap();
        drop(conn);
        assert_eq!(titles(db, "b1").0, "我的活着");
    }
}
