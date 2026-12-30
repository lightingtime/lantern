//! Relationships between a book's people, collected in the background and read
//! only up to a position.

mod alias_joins;
pub(crate) mod changes;
pub(crate) mod checks;
pub(crate) mod collect;
mod groups;
pub(crate) mod names;
mod passage_names;
pub(crate) mod store;
pub(crate) mod view;
mod whose;
