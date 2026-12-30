/**
 * Lantern AI Eval Request Builder (Node, zero dependencies).
 *
 * Packages `scenarios.json` into the exact request JSON consumed by the real
 * Rust assembler (`src-tauri/src/commands/ai/context/eval.rs`).
 *
 * Uses the reader's real hand-off module (`src/services/aiHandoff.ts`) directly
 * under Node's type stripping; contains no backend prompt mirror.
 */

// reader-interaction.ts names DOM node constants; Node has none, and the
// hand-off only uses its string helpers.
globalThis.Node ??= { ELEMENT_NODE: 1, TEXT_NODE: 3 };
const { composerQuoteFromHandoff, handoffFromStashedSelection, quotedContextBlock } =
  await import("../../src/services/aiHandoff.ts");

/** Which reader surface each chat entry stands for. */
const HANDOFF_SOURCES = {
  context_menu_quote_to_chat: "context_menu",
  learning_card_ask_ai: "learning_card",
  explain_popover_followup: "explain",
  ai_chat: "auto_selection",
};

const CHAT_ENTRIES = new Set([
  "ai_chat",
  "context_menu_quote_to_chat",
  "learning_card_ask_ai",
  "explain_popover_followup",
  "chat_detail_view",
]);

const READING_AID_ENTRIES = new Set(["pregloss", "sentence_gloss", "weave"]);

// The reader-side half of a chat turn: what the frontend packs and sends.
function chatFrontend(scenario, bookSpec) {
  const indexStatus = scenario.indexStatus ?? bookSpec.indexStatus ?? "ready";
  const settings = scenario.settings ?? {};
  const language = settings.language ?? "zh";
  const spoilerGuardSetting = settings.spoilerGuard !== false;
  const spoilerOverride = Boolean(scenario.spoilerOverride);

  let currentSectionIndex = scenario.location?.sectionIndex ?? null;
  let currentChapter = scenario.location?.chapter ?? null;
  let viewportText = scenario.viewportText?.trim() || null;
  const bookAuthor = bookSpec.author;

  // The app's own hand-off (`src/services/aiHandoff.ts`), not a mirror of it:
  // each entry builds its quote through the same factory the reader uses.
  let handoff = null;
  if (scenario.entry === "chat_detail_view") {
    // ChatDetailView.tsx + chat-detail-helpers.ts (`deriveBookIdentity`):
    // book title + author only; no old chapter / sectionIndex / viewport.
    currentChapter = null;
    currentSectionIndex = null;
    viewportText = null;
  } else if (scenario.selection?.text) {
    const source = HANDOFF_SOURCES[scenario.entry] ?? "auto_selection";
    const extra = {};
    if (scenario.entry === "learning_card_ask_ai" && scenario.cardResultJson) {
      extra.focusWordFrom = scenario.cardResultJson.sourceText;
      extra.priorAnalysis = { kind: "learning_card", result: scenario.cardResultJson };
    } else if (scenario.entry === "explain_popover_followup" && scenario.priorAnswer) {
      extra.priorAnalysis = { kind: "explanation", text: scenario.priorAnswer };
    }
    handoff = handoffFromStashedSelection(scenario.selection, source, extra);
  }
  const focusWord = handoff?.focusWord ?? null;

  // useAiChat.ts `messageContentForApi`: the question, then the quote block,
  // then the earlier analysis.
  const blocks = [];
  if (handoff) {
    blocks.push(quotedContextBlock(composerQuoteFromHandoff(handoff)));
    if (handoff.priorAnalysis) {
      blocks.push(`[Existing learning-card analysis]\n${handoff.priorAnalysis}\n[/Existing learning-card analysis]`);
    }
  }
  const latestUserContent =
    blocks.length > 0 ? `${scenario.userQuestion}\n\n${blocks.join("\n\n")}` : scenario.userQuestion;

  const rawHistory = (scenario.history ?? []).map((m) => ({ role: m.role, content: m.content }));
  const allMessages = [...rawHistory, { role: "user", content: latestUserContent }];

  return {
    indexStatus,
    language,
    spoilerGuardSetting,
    spoilerOverride,
    currentSectionIndex,
    currentChapter,
    viewportText,
    bookAuthor,
    focusWord,
    allMessages,
  };
}

// The reader's settings as `context/eval.rs` stages them for an entry that
// reads them (`LearnerSettings`).
function learnerFor(scenario) {
  const s = scenario.settings ?? {};
  return {
    language: s.language ?? null,
    cefr: s.cefr ?? null,
    explanationMode: s.explanationMode ?? null,
    explanationStyle: s.explanationStyle ?? null,
    translationLanguage: s.translationLanguage ?? null,
    profile: s.profile ?? null,
  };
}

function readingAidRequestFor(books, scenario) {
  const bookSpec = books[scenario.book];
  if (!bookSpec) throw new Error(`Unknown book key: ${scenario.book}`);
  return {
    id: scenario.id,
    entry: scenario.entry,
    book: bookSpec,
    language: scenario.settings?.language ?? "zh",
    cefr: scenario.settings?.cefr ?? null,
    explanationMode: scenario.settings?.explanationMode ?? null,
    sectionIndex: scenario.location?.sectionIndex ?? 0,
    vocabHint: scenario.vocabHint ?? [],
  };
}

// The request `context/eval.rs` hands to the real Rust assembler
// (`--emit-requests`), by entry: what the reader's side sends that command.
export function chatRequestFor(books, scenario) {
  if (READING_AID_ENTRIES.has(scenario.entry)) return readingAidRequestFor(books, scenario);
  const bookSpec = books[scenario.book];
  if (!bookSpec) throw new Error(`Unknown book key: ${scenario.book}`);
  if (scenario.entry === "learning_card") {
    // Mirrors LearningCardController's `ai_learning_card` call; an empty
    // cardConfig is the default card.
    return {
      id: scenario.id,
      entry: "learning_card",
      learner: learnerFor(scenario),
      lookupMemory: scenario.lookupMemory ?? null,
      text: scenario.selection?.text ?? "",
      context: scenario.selection?.sentence ?? null,
      kind: scenario.cardKind ?? "word",
      bookTitle: bookSpec.title,
      bookAuthor: bookSpec.author ?? null,
      chapter: scenario.location?.chapter ?? null,
      cardConfig: "",
    };
  }
  if (scenario.entry === "explain") {
    // Mirrors ExplainPopover's `ai_explain` call.
    return {
      id: scenario.id,
      entry: "explain",
      learner: learnerFor(scenario),
      passage: scenario.selection?.text ?? "",
      surrounding: scenario.selection?.sentence ?? null,
      bookTitle: bookSpec.title,
      bookAuthor: bookSpec.author ?? null,
      chapter: scenario.location?.chapter ?? null,
    };
  }
  const settings = scenario.settings ?? {};
  const indexStatus = scenario.indexStatus ?? bookSpec.indexStatus ?? "ready";
  const language = settings.language ?? "zh";
  const spoilerGuard = settings.spoilerGuard !== false;
  if (scenario.entry === "translation") {
    return {
      id: scenario.id,
      entry: "translation",
      book: bookSpec,
      indexStatus,
      language,
      spoilerGuard,
      readingSectionIndex: scenario.location?.sectionIndex ?? null,
      readingCfi: scenario.location?.cfi ?? null,
      progress: scenario.location?.progress ?? null,
      translation: {
        text: scenario.selection?.text ?? "",
        context: scenario.selection?.sentence ?? null,
        bookTitle: bookSpec.title,
        bookAuthor: bookSpec.author ?? null,
        chapter: scenario.location?.chapter ?? null,
        targetLanguage: settings.translationLanguage ?? language,
      },
    };
  }
  if (scenario.entry === "xray") {
    return {
      id: scenario.id,
      entry: "xray",
      book: bookSpec,
      indexStatus,
      language,
      spoilerGuard,
      readingSectionIndex: scenario.location?.sectionIndex ?? null,
      readingCfi: scenario.location?.cfi ?? null,
      progress: scenario.location?.progress ?? null,
      xray: {
        entity: scenario.selection?.text ?? "",
        visibleContext: scenario.viewportText ?? scenario.selection?.sentence ?? null,
        currentLocation: scenario.location?.cfi ?? null,
        wholeBook: Boolean(scenario.spoilerOverride),
      },
    };
  }
  if (!CHAT_ENTRIES.has(scenario.entry)) return null;
  const f = chatFrontend(scenario, bookSpec);
  const rawPrev = scenario.history?.length ? scenario.history[scenario.history.length - 1] : null;
  const prevAssistant = rawPrev?.role === "assistant" ? rawPrev : null;
  return {
    id: scenario.id,
    entry: "chat",
    book: bookSpec,
    indexStatus: f.indexStatus,
    language: f.language,
    spoilerGuard: f.spoilerGuardSetting,
    readingSectionIndex: scenario.location?.sectionIndex ?? null,
    readingCfi: scenario.location?.cfi ?? null,
    libraryQuotes: scenario.libraryQuotes ?? [],
    bookSummaries: scenario.bookSummaries ?? null,
    fullTextThresholdTokens: scenario.settings?.fullTextThresholdTokens ?? null,
    profile: scenario.settings?.profile ?? null,
    progress: scenario.location?.progress ?? null,
    previousSnapshotMatches: Boolean(prevAssistant) && f.indexStatus === "ready",
    chat: {
      messages: f.allMessages,
      bookTitle: bookSpec.title,
      bookAuthor: f.bookAuthor,
      currentChapter: f.currentChapter,
      currentSectionIndex: f.currentSectionIndex,
      previousRoute: prevAssistant?.route ?? null,
      previousSectionIndex: prevAssistant?.sectionIndex ?? null,
      previousSectionEndIndex: prevAssistant?.sectionEndIndex ?? null,
      spoilerOverride: f.spoilerOverride || null,
      viewportText: f.viewportText,
      focusWord: f.focusWord ?? null,
    },
  };
}

export function estimateTokens(messages) {
  let chars = 0;
  for (const m of messages) chars += (m.content ?? "").length;
  return Math.ceil(chars / 3.5);
}
