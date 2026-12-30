# AI context layer

What each AI entry sends a provider is assembled in `src-tauri/src/commands/ai/context/`,
not inside each command. Audit 2026-12-08 found 21 entries each building their own prompt,
so a rule fixed in one (the selected sentence, reading protection, the reader's language)
stayed broken in the others.

## Shape

- `context/chat.rs` — `assemble_chat(db, env, ChatEnvelope) -> ChatAssembly`: route,
  reading-protection cutoff, sources, history and system content for `ai_chat`. Everything
  that reaches outside the database goes through `ChatEnv` (intent tie-break, query
  embedding, UI events, scheduling an index build). `ai_chat` passes `TauriChatEnv`; the
  command itself only claims the answer slot and streams.
- `context/language.rs` — `normalize_language` / `response_language`: any `zh*` locale tag
  is Chinese. Every entry reads the `language` setting through it.
- `context/learner.rs` — `LearnerSettings::load` / `from_conn`: explanation mode, CEFR level,
  style, translation language and app language, normalized once, plus `explains_in_english()`
  and `reader()`. Shared by the learning card, explain, custom actions and background reading
  aids (`pregloss`, `sentence_gloss`, `weave`). Learning card, explain and custom actions also
  carry the reader profile (`profile::injection_block`); `pregloss` and `sentence_gloss` key
  their local cache by variant so Chinese/English glosses and sub-B1 supersets stay cached apart.
- `context/retrieval.rs` — shared reading-protection cutoff and excerpt retrieval used by
  `chat.rs` and `person_card.rs`.
- Each entry keeps its own `assemble_<entry>` next to its command (`learning_card.rs`,
  `explain.rs`, `custom_action.rs`, `translation.rs`, `person_card.rs`); the command validates,
  assembles and streams.
- `context/eval.rs` — the AI eval's bridge (test-only): imports a scenario's fixture book into
  a fresh library and dispatches by `entry` across `chat` (`assemble_chat` with an offline
  `ChatEnv`), `learning_card`, `explain`, `translation`, `xray`, and the background reading
  aids (`pregloss`, `sentence_gloss`, `weave` via their real `ensure_chunks` pipelines). See
  `scripts/ai-eval/README.md`.

## Rules

- A new AI entry assembles through this layer. Moving an existing one in keeps its prompt
  byte-for-byte unless the PR names the change; its eval scenarios move from the JS mirror
  to the Rust output in the same PR.
- Network calls stay behind the env trait so the eval and unit tests never need a key.
- Prompt caching stays as it is (stable / variable halves); budgets and cache tiers are out
  of scope (audit plan 4, not taken).

Plan and order of the remaining moves: project folder `ai-context-stage3-2026-12-09/PR拆分.md`.
