use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

mod answer;
pub(crate) mod book_index;
mod chat;
mod complete_text;
pub(crate) mod context;
mod custom_action;
mod explain;
mod intent;
mod learning_card;
mod lookup;
mod people_relations;
mod person_aliases;
mod person_card;
mod person_intro;
mod prompt;
mod request_counts;
mod routing;
mod stream;
mod title;
mod usage;
pub(crate) mod vocabulary;
mod word_forms;

// Command modules are re-exported whole: `#[tauri::command]` generates companion
// items next to each function, and `tauri::generate_handler!` in lib.rs resolves
// all of them through `commands::ai::<name>`.
pub use answer::*;
pub use book_index::*;
pub use chat::*;
pub use complete_text::*;
pub(crate) use context::learner;
pub use custom_action::*;
pub use explain::*;
pub use learning_card::*;
pub(crate) use learning_card::{append_reading_assist_rule, validate_reading_assist_replacements};
pub use lookup::*;
pub use people_relations::*;
pub use person_aliases::*;
pub use person_card::*;
pub use person_intro::*;
pub use request_counts::*;
pub use stream::*;
pub use title::*;
pub use usage::*;
pub use vocabulary::*;
pub use word_forms::*;

pub(crate) use prompt::book_reference_block;
