//! Collecting a book's relationships, one passage a request.
//!
//! A passage is whole chunks of one section, about `PASSAGE_TOKENS` together:
//! small passages leave fewer people out than one big request, and a failure
//! costs one of them. What comes back is checked (`checks`) and saved with its
//! place (`store`). Every answer is on file (`paid`), usable or not, and that file
//! is what says whether a passage has been asked about.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use futures::{Stream, StreamExt};
use rusqlite::{params, Connection};
use tauri::{AppHandle, Emitter, Runtime};

use super::changes::follow_changes;
use super::checks::{read_answer, PassageChunk, MAX_OUTPUT_TOKENS, PROMPT, PROMPT_VERSION};
use super::passage_names::{self, ask_names};
use super::store::{self, find_word, Passage, PassageResult, ReadUpTo};
use crate::ai::grounding::{paid, spoiler, summarize::SECTIONS_AHEAD};
use crate::ai::router::{self, AiRequestPurpose, AiRetryMode, PromptCacheMode};
use crate::commands::ai::ChatMessage;
use crate::commands::pregloss::CallFailures;
use crate::commands::shelf_auto_status::remedy;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

/// Auto-analysis job id and `ai_usage_records.feature` tag.
pub const JOB_ID: &str = "book_relations";

const PASSAGE_TOKENS: usize = 3_000;
/// A title page or a dedication relates nobody.
const SHORT_PASSAGE_TOKENS: usize = 50;
/// How often a run looks whether it is still wanted.
const STILL_WANTED_EVERY: Duration = Duration::from_millis(250);

/// One passage as it is asked about.
pub(super) struct Cut {
    pub(super) key: String,
    section_index: i64,
    pub(super) first_chunk_index: i64,
    first_char_end: Option<i64>,
    tokens: usize,
    pub(super) chunks: Vec<PassageChunk>,
    /// When the answer was made that was on file as the run began. Only told
    /// apart from another, never compared with a clock: that can be set back.
    answered: Option<i64>,
}

impl Cut {
    #[cfg(test)]
    pub(super) fn of(chunks: Vec<PassageChunk>) -> Self {
        Self {
            key: String::new(),
            section_index: 0,
            first_chunk_index: 0,
            first_char_end: None,
            tokens: 0,
            chunks,
            answered: None,
        }
    }

    pub(super) fn text(&self) -> String {
        let text: Vec<_> = self
            .chunks
            .iter()
            .map(|chunk| chunk.text.as_str())
            .collect();
        text.join("\n\n")
    }

    fn messages(&self) -> Vec<ChatMessage> {
        let message = |role: &str, content: String| ChatMessage {
            role: role.to_string(),
            content,
        };
        vec![
            message("system", PROMPT.to_string()),
            message("user", self.text()),
        ]
    }

    fn names_one_of(&self, names: &[String]) -> bool {
        self.chunks.iter().any(|chunk| {
            names
                .iter()
                .any(|name| find_word(&chunk.text, name, usize::MAX))
        })
    }
}

pub(super) fn not_ready() -> AppError {
    AppError::Other("AI_INDEX_NOT_READY".to_string())
}

fn cut_book(conn: &Connection, book_id: &str) -> AppResult<Vec<Cut>> {
    let mut cuts = cut_sections(conn, book_id, PASSAGE_TOKENS)?;
    for cut in &mut cuts {
        cut.key = passage_key(cut);
    }
    Ok(cuts)
}

/// What a passage is known by.
pub(super) fn passage_key(cut: &Cut) -> String {
    paid::input_sha256(&cut.messages(), Some(MAX_OUTPUT_TOKENS))
}

/// The book in runs of whole chunks of one section, up to `limit` tokens each.
pub(super) fn cut_sections(conn: &Connection, book_id: &str, limit: usize) -> AppResult<Vec<Cut>> {
    let mut statement = conn.prepare(
        "SELECT c.id, c.section_index, c.chunk_index, c.char_end, c.token_estimate, c.text
         FROM book_chunks c JOIN book_index_state s ON s.book_id = c.book_id
         WHERE c.book_id = ?1 AND s.status = 'ready' ORDER BY c.chunk_index",
    )?;
    let mut rows = statement.query(params![book_id])?;
    let mut cuts: Vec<Cut> = Vec::new();
    while let Some(row) = rows.next()? {
        let section_index = row.get(1)?;
        let tokens = row.get::<_, i64>(4)? as usize;
        let chunk = PassageChunk {
            id: row.get(0)?,
            text: row.get(5)?,
        };
        match cuts.last_mut() {
            Some(cut) if cut.section_index == section_index && cut.tokens + tokens <= limit => {
                cut.tokens += tokens;
                cut.chunks.push(chunk);
            }
            _ => cuts.push(Cut {
                key: String::new(),
                section_index,
                first_chunk_index: row.get(2)?,
                first_char_end: row.get(3)?,
                tokens,
                chunks: vec![chunk],
                answered: None,
            }),
        }
    }
    if cuts.is_empty() {
        return Err(not_ready());
    }
    Ok(cuts)
}

/// Where the first passage starts that nobody has asked about yet.
pub(super) fn first_unasked(conn: &Connection, book_id: &str) -> AppResult<Option<i64>> {
    for cut in cut_book(conn, book_id)? {
        if store::passage_state(conn, book_id, &cut.key)?.is_none() {
            return Ok(Some(cut.first_chunk_index));
        }
    }
    Ok(None)
}

/// Whether passages the reader has got into are still to be asked about: the
/// card says so rather than that there are no relationships. So are those whose
/// names nobody has asked about: people may still turn out to be one.
pub(crate) fn unread_before(conn: &Connection, book_id: &str, upto: ReadUpTo) -> AppResult<bool> {
    for cut in cut_book(conn, book_id)? {
        if upto.admits(cut.section_index, cut.first_chunk_index, cut.first_char_end)
            && (store::passage_state(conn, book_id, &cut.key)?.is_none()
                || passage_names::missing(conn, book_id, &cut)?)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `(missing, answered)`: the passages nobody has asked about on this index,
/// without and with an answer on file.
pub(crate) fn unasked(conn: &Connection, book_id: &str) -> AppResult<(i64, i64)> {
    let (mut missing, mut answered) = (0, 0);
    for cut in cut_book(conn, book_id)? {
        if cut.tokens < SHORT_PASSAGE_TOKENS
            || store::passage_state(conn, book_id, &cut.key)?.is_some()
        {
            continue;
        }
        if paid::asked(conn, book_id, paid::Kind::Relations, &cut.key)?.is_some() {
            answered += 1;
        } else {
            missing += 1;
        }
    }
    Ok((missing, answered))
}

/// What a run is for.
#[derive(Clone, Copy)]
pub(crate) enum Run<'a> {
    /// The reader opened the card of a person with these names: what they have
    /// read, the nearest passages with that person first, then a few chapters
    /// ahead. A passage that came to nothing before is left alone.
    Follow { names: &'a [String] },
    /// 「整理整本书」.
    WholeBook,
    /// The whole book again, for an index made anew: from the answers on file,
    /// of whatever use they were, and asking only where there is none.
    Restore,
}

/// The passages `run` still has to ask about, in the order it asks.
fn still_to_ask(conn: &Connection, book_id: &str, run: Run<'_>) -> AppResult<Vec<Cut>> {
    let mut cuts = Vec::new();
    for mut cut in cut_book(conn, book_id)? {
        let open = match store::passage_state(conn, book_id, &cut.key)? {
            Some(true) => false,
            Some(false) => matches!(run, Run::WholeBook),
            None => true,
        };
        if open {
            let asked = paid::asked(conn, book_id, paid::Kind::Relations, &cut.key)?;
            cut.answered = asked.map(|asked| asked.at);
            cuts.push(cut);
        }
    }
    in_order(conn, book_id, run, cuts)
}

/// The passages `run` is about that are done, in the order it asks.
pub(super) fn passages_for(conn: &Connection, book_id: &str, run: Run<'_>) -> AppResult<Vec<Cut>> {
    let mut done = Vec::new();
    for cut in cut_book(conn, book_id)? {
        if store::passage_state(conn, book_id, &cut.key)? == Some(true) {
            done.push(cut);
        }
    }
    in_order(conn, book_id, run, done)
}

fn in_order(
    conn: &Connection,
    book_id: &str,
    run: Run<'_>,
    mut cuts: Vec<Cut>,
) -> AppResult<Vec<Cut>> {
    if let Run::Follow { names } = run {
        let at = spoiler::reading_section(conn, book_id)?;
        cuts.retain(|cut| cut.section_index <= at + SECTIONS_AHEAD);
        cuts.sort_by_cached_key(|cut| {
            let place = cut.first_chunk_index;
            if cut.section_index > at {
                (2, place)
            } else if cut.names_one_of(names) {
                (0, -place)
            } else {
                (1, -place)
            }
        });
    }
    Ok(cuts)
}

/// What a run came to. Its parts are put together with `add`: in whatever
/// order they end, the same is tried again. Only the words the reader is told
/// may differ, between two failures that ask for the same.
#[derive(Debug, Default)]
pub(crate) struct Outcome {
    /// Some of it was done by this run.
    pub(crate) wrote: bool,
    /// Why the rest is missing; `None` when nothing is. Of several reasons, the
    /// one that asks for the most (`remedy`): it decides what is tried again,
    /// and is what the reader is told.
    pub(crate) failure: Option<AppError>,
    /// The next request or its answer would be lost too.
    pub(super) stopped: bool,
}

impl Outcome {
    /// For something that broke off: no answer, or one that was not saved.
    pub(super) fn broken(error: AppError) -> Self {
        Self {
            wrote: false,
            // What can't be saved is not worth paying for.
            stopped: matches!(error, AppError::Db(_)),
            failure: Some(error),
        }
    }

    pub(super) fn add(&mut self, next: Outcome) {
        self.wrote |= next.wrote;
        self.stopped |= next.stopped;
        let asks = |failure: &Option<AppError>| failure.as_ref().map(remedy);
        if asks(&next.failure) > asks(&self.failure) {
            self.failure = next.failure;
        }
    }
}

/// The same thing asked for twice at once is one request: the second waits,
/// and finds what the first came to.
pub(crate) fn turn(db: &Db, book_id: &str, key: &str) -> Arc<tokio::sync::Mutex<()>> {
    type Turns = HashMap<(usize, String, String), Weak<tokio::sync::Mutex<()>>>;
    static TURNS: OnceLock<Mutex<Turns>> = OnceLock::new();
    let mut turns = TURNS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    turns.retain(|_, turn| turn.strong_count() > 0);
    let library = Arc::as_ptr(&db.conn) as usize;
    let slot = turns
        .entry((library, book_id.to_string(), key.to_string()))
        .or_default();
    slot.upgrade().unwrap_or_else(|| {
        let turn = Arc::default();
        *slot = Arc::downgrade(&turn);
        turn
    })
}

/// Ask about one passage and save what holds up.
#[allow(clippy::too_many_arguments)]
async fn ask_one<F, Fut>(
    db: &Db,
    book_id: &str,
    run: Run<'_>,
    cut: &Cut,
    model: &str,
    calls: &CallFailures,
    ask: &F,
) -> AppResult<Outcome>
where
    F: Fn(Vec<ChatMessage>) -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    let turn = turn(db, book_id, &cut.key);
    let _turn = turn.lock().await;
    let (first, last) = (&cut.chunks[0].id, &cut.chunks[cut.chunks.len() - 1].id);
    let read = |answer: &str| {
        read_answer(answer, &cut.chunks, |name| {
            store::printed_before(&db.reader(), book_id, name, cut.first_chunk_index)
                .unwrap_or(false)
        })
    };
    let on_file = {
        let conn = db.reader();
        if store::passage_state(&conn, book_id, &cut.key)? == Some(true) {
            return Ok(Outcome {
                wrote: true,
                ..Outcome::default()
            });
        }
        if !store::is_current(&conn, book_id, first)? {
            return Err(not_ready());
        }
        paid::asked(&conn, book_id, paid::Kind::Relations, &cut.key)?
    };
    // An answer that could not be used is an answer too, except to a
    // 「整理整本书」 that began after it.
    let on_file = on_file.filter(|asked| {
        !matches!(run, Run::WholeBook)
            || cut.answered != Some(asked.at)
            || read(&asked.output).is_some()
    });
    let mut refused = None;
    let (answer, model, is_new) = match on_file {
        Some(asked) => (asked.output, asked.model, false),
        None if cut.tokens < SHORT_PASSAGE_TOKENS => ("NONE".to_string(), String::new(), false),
        None => {
            calls.check()?;
            match calls.keep(ask(cut.messages()).await) {
                Ok(answer) => (answer, model.to_string(), true),
                // Refused, or broken off at the limit: asked again, this passage
                // would most likely come to the same, and be paid for.
                Err(error) if router::is_about_this_answer(&error) => {
                    refused = Some(error);
                    (String::new(), model.to_string(), true)
                }
                Err(error) => return Err(error),
            }
        }
    };
    let relations = read(&answer);
    let result = match &relations {
        Some(relations) => PassageResult::Done {
            relations,
            model: &model,
            prompt_version: PROMPT_VERSION,
        },
        None => PassageResult::Failed,
    };
    let passage = Passage {
        key: &cut.key,
        first_chunk_id: first,
        last_chunk_id: last,
    };
    let mut conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    // Kept for the book's next index if this one is gone, not for a book that is.
    if is_new {
        let key = paid::Key {
            kind: paid::Kind::Relations,
            input_sha256: cut.key.clone(),
            model: model.clone(),
        };
        paid::store_for_book(&conn, book_id, &key, &answer)?;
    }
    if !store::save_passage(&mut conn, book_id, &passage, &result)? {
        return Err(not_ready());
    }
    let given_up = !is_new && matches!(run, Run::Restore);
    let unusable = || refused.unwrap_or_else(|| AppError::Other("AI_EMPTY_RESPONSE".to_string()));
    Ok(Outcome {
        wrote: relations.is_some(),
        failure: (relations.is_none() && !given_up).then(unusable),
        stopped: false,
    })
}

/// Everything of a run but the request itself. Dropping it stops it; what was
/// saved stays, and the next run asks only for the rest.
async fn collect_with<F, Fut>(
    db: &Db,
    book_id: &str,
    run: Run<'_>,
    parallel: usize,
    saved: impl Fn(),
    ask: F,
) -> AppResult<Outcome>
where
    F: Fn(Vec<ChatMessage>) -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    let cuts = still_to_ask(&db.reader(), book_id, run)?;
    let model = paid::background_model(db).unwrap_or_default();
    let calls = CallFailures::default();
    let (model, calls, ask) = (&model, &calls, &ask);
    let answers = futures::stream::iter(cuts)
        .map(|cut| async move { ask_one(db, book_id, run, &cut, model, calls, ask).await })
        .buffer_unordered(parallel.max(1));
    Ok(sum_up(answers, calls, saved).await)
}

/// What the requests of a run came to together.
pub(super) async fn sum_up(
    answers: impl Stream<Item = AppResult<Outcome>>,
    calls: &CallFailures,
    saved: impl Fn(),
) -> Outcome {
    let mut answers = Box::pin(answers);
    let mut outcome = Outcome::default();
    while let Some(done) = answers.next().await {
        let done = done.unwrap_or_else(Outcome::broken);
        if done.wrote {
            saved();
        }
        outcome.add(done);
        // The requests that wait for a slot are dropped before they get one.
        if outcome.stopped {
            return outcome;
        }
    }
    outcome.stopped = calls.check().is_err();
    outcome
}

/// The passages, then whose names they print, then what later chapters change.
/// The last is sent with `judge`, which lets the model think: it weighs a whole
/// chapter against up to 40 notes. Told not to think, Haiku thought aloud in 17
/// of 36 answers instead, and named changes that the chapter does not make.
async fn all_steps<F, Fut>(
    db: &Db,
    book_id: &str,
    run: Run<'_>,
    parallel: usize,
    saved: impl Fn(),
    ask: F,
    judge: F,
) -> AppResult<Outcome>
where
    F: Fn(Vec<ChatMessage>) -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    let mut outcome = collect_with(db, book_id, run, parallel, &saved, &ask).await?;
    if !outcome.stopped {
        let names = ask_names(db, book_id, run, parallel, &saved, &ask).await;
        outcome.add(names.unwrap_or_else(Outcome::broken));
    }
    if !outcome.stopped {
        let changes = follow_changes(db, book_id, parallel, &saved, &judge).await;
        outcome.add(changes.unwrap_or_else(Outcome::broken));
    }
    Ok(outcome)
}

/// `run`, dropped once it is no longer `wanted`: its requests may be waiting
/// for a slot, and would go out later.
async fn while_wanted<T>(
    run: impl Future<Output = AppResult<T>>,
    wanted: impl Fn() -> bool,
) -> AppResult<T> {
    let withdrawn = async {
        while wanted() {
            tokio::time::sleep(STILL_WANTED_EVERY).await;
        }
    };
    tokio::select! {
        biased;
        () = withdrawn => Err(AppError::Other("AI_REQUEST_CANCELLED".to_string())),
        outcome = run => outcome,
    }
}

/// Collect what `run` asks for. Each saved passage is announced as
/// `ai-relations-{book_id}`, without a word on how many are to come. The run
/// stops when the job's switch is turned off, or when it is no longer
/// `wanted`.
pub(crate) async fn collect<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    run: Run<'_>,
    wanted: impl Fn(&Connection) -> bool,
) -> AppResult<Outcome> {
    let origin = match run {
        Run::Follow { .. } | Run::Restore => "auto",
        Run::WholeBook => "user",
    };
    let event = format!("ai-relations-{book_id}");
    let parallel = router::index_context_concurrency(db);
    let saved = || {
        let _ = app.emit(&event, ());
    };
    let wanted = || {
        let conn = db.reader();
        crate::commands::auto_analysis::is_enabled(&conn, JOB_ID) && wanted(&conn)
    };
    let wanted = &wanted;
    let ask = |purpose: AiRequestPurpose| {
        move |messages: Vec<ChatMessage>| async move {
            if !wanted() {
                return Err(AppError::Other("AI_REQUEST_CANCELLED".to_string()));
            }
            router::complete_with_failover_cached(
                app,
                db,
                secrets,
                &messages,
                Some(MAX_OUTPUT_TOKENS),
                purpose,
                AiRetryMode::Automatic,
                None,
                None,
                origin,
                JOB_ID,
                PromptCacheMode::SystemOnly,
                None,
            )
            .await
            .map(|completion| completion.text)
        }
    };
    let (quick, judge) = (
        ask(AiRequestPurpose::BackgroundUtility),
        ask(AiRequestPurpose::BackgroundAnalysis),
    );
    let run = all_steps(db, book_id, run, parallel, saved, quick, judge);
    while_wanted(run, wanted).await
}

#[cfg(test)]
#[path = "collect_tests.rs"]
mod tests;
