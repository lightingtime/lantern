// @browser-test
import assert from "node:assert/strict";
import test from "node:test";
import { runSettingsFixture as run } from "./settings-fixture-helper.ts";

/**
 * `get_all_settings` failing must not look like "nothing stored": nothing may
 * write on its own then, and no control may save the default it shows.
 */
const MODAL_IMPORTS = `
  import { useState } from "react";
  import { MemoryRouter } from "react-router";
  import SettingsModal from "./src/components/SettingsModal";
  function Host() {
    const [open, setOpen] = useState(true);
    window.setOpen = setOpen;
    return <MemoryRouter><SettingsModal open={open} onClose={() => {}} initialSection="learning" /></MemoryRouter>;
  }
`;

test("学习 writes nothing after a failed read, and reads again when reopened", async (t) => {
  const result = await run(t, MODAL_IMPORTS, `
    stored = { translation_language: "ja", cefr_level: "C1" };
    render(<Host />);
    await sleep(500);
    const shown = document.body.textContent.includes(en["settings.learner.translationLanguage"]);
    const failed = [...writes];
    failing = false;
    window.setOpen(false);
    await sleep(300);
    window.setOpen(true);
    await sleep(500);
    return { shown, failed, after: writes, recovered: document.body.textContent.includes(en["settings.learner.translationLanguage"]) };
  `);
  assert.deepEqual(result, { shown: false, failed: [], after: [], recovered: true });
});

for (const [layout, width] of [["desktop", 1200], ["phone", 500]] as const) {
  test(`a failed read says so in the ${layout} pane, and 重试 reads again`, async (t) => {
    const result = await run(t, MODAL_IMPORTS, `
      stored = { translation_language: "ja", cefr_level: "C1" };
      render(<Host />);
      await sleep(500);
      const said = () => document.body.textContent.includes(en["settings.loadFailed"]);
      const first = said();
      button(en["common.retry"]).click();
      await sleep(300);
      const stillFailing = said() && !button(en["common.retry"]).disabled;
      failing = false;
      button(en["common.retry"]).click();
      await sleep(500);
      return { first, stillFailing, after: said(), writes, shown: document.body.textContent.includes(en["settings.learner.translationLanguage"]) };
    `, width);
    assert.deepEqual(result, { first: true, stillFailing: true, after: false, writes: [], shown: true });
  });
}

test("first-run onboarding does not appear after a failed read", async (t) => {
  const result = await run(t, `
    import { MemoryRouter } from "react-router";
    import BookOpenGateProvider from "./src/components/BookOpenGateProvider";
    import OnboardingCard from "./src/components/onboarding/OnboardingCard";
  `, `
    render(<MemoryRouter><BookOpenGateProvider><OnboardingCard /></BookOpenGateProvider></MemoryRouter>);
    await sleep(500);
    return { dialog: Boolean(document.querySelector('[role="dialog"]')), writes };
  `);
  assert.deepEqual(result, { dialog: false, writes: [] });
});

test("a book the system asked to open is not held back by a failed read", async (t) => {
  const result = await run(t, `
    import { emit } from "@tauri-apps/api/event";
    import { MemoryRouter } from "react-router";
    import BookOpenGateProvider from "./src/components/BookOpenGateProvider";
    import OpenRequests from "./src/components/OpenRequests";
  `, `
    let asked = 0;
    answers.take_open_request = "b1";
    Object.defineProperty(answers, "get_book", { enumerable: true, get: () => { asked += 1; return null; } });
    render(<MemoryRouter><BookOpenGateProvider><OpenRequests /></BookOpenGateProvider></MemoryRouter>);
    await sleep(200);
    await emit("book-open-requested");
    await sleep(300);
    return { asked: asked > 0 };
  `);
  assert.deepEqual(result, { asked: true });
});

for (const [name, path, element] of [
  ["讨论 toggles", "DiscussionSettings", "<DiscussionSettings />"],
  ["profile length row", "ProfileSoftLimitRow", "<ProfileSoftLimitRow onSaved={() => {}} />"],
  ["background start card", "BackgroundStartCard", "<BackgroundStartCard />"],
]) {
  test(`the ${name} offer nothing to click after a failed read`, async (t) => {
    const result = await run(t, `import ${path} from "./src/components/settings/${path}";`, `
      answers.ai_list_profiles = ["p1", "p2"].map((id) => ({ id, label: id, provider: "openai", model: id, enabled: true }));
      render(${element});
      await sleep(500);
      return { controls: document.querySelectorAll("button, input").length, writes };
    `);
    assert.deepEqual(result, { controls: 0, writes: [] });
  });
}

test("turning a model on does not reassign roles when the stored choices cannot be read", async (t) => {
  const result = await run(t, 'import AiSettings from "./src/components/settings/AiSettings";', `
    const profile = (id, model, enabled) => ({
      id, label: id, provider: "ollama", base_url: "http://localhost:11434", model, enabled,
      auth_mode: "api_key", priority: id === "p1" ? 0 : 1, temperature: 0.3, api_mode: "auto", reasoning_effort: null,
      reasoning_effort_all_features: false, keep_alive: null, state: "ok", cooldown_until: null, last_error_kind: null,
      last_used_at: null, last_latency_ms: null,
    });
    answers.ai_list_profiles = [profile("p1", "model-a", true), profile("p2", "model-b", false)];
    answers.openai_oauth_status = { connected: false };
    render(<AiSettings showSavedToast={() => {}} />);
    await sleep(500);
    button("2 models").click();
    await sleep(300);
    button("model-b")?.click();
    await sleep(300);
    const toggle = document.querySelector('[data-ai-page="model"] [role="switch"]');
    toggle?.click();
    await sleep(500);
    return { toggled: Boolean(toggle), writes };
  `);
  assert.deepEqual(result, { toggled: true, writes: [] });
});

test("making a meaning the main one does not drop the other words' choices after a failed read", async (t) => {
  const result = await run(t, `
    import { MemoryRouter } from "react-router";
    import BookOpenGateProvider from "./src/components/BookOpenGateProvider";
    import DictionaryContent from "./src/components/DictionaryContent";
  `, `
    const row = (id, book) => ({
      id, book_id: book, book_title: book, word: "lantern", definition: "a light " + id, context_sentence: null,
      context_explanation: null, cfi: null, mastery: "new", mastery_source: "manual", mastery_reason: null,
      list_status: "confirmed", review_count: 0, next_review_at: null, review_interval_days: 0,
      created_at: 1, updated_at: 1, last_reviewed_at: null, last_review_rating: null,
    });
    answers.list_all_vocab_words = [row("r1", "b1"), row("r2", "b2")];
    answers.list_all_lookup_records = { records: [], next_cursor: null, total: 0, books: [] };
    answers.list_notes = { notes: [] };
    render(<MemoryRouter><BookOpenGateProvider><DictionaryContent /></BookOpenGateProvider></MemoryRouter>);
    await sleep(500);
    [...document.querySelectorAll("span")].find((s) => s.textContent === "lantern")?.click();
    await sleep(300);
    button("other definition")?.click();
    await sleep(200);
    const make = button(en["vocab.merged.makePrimary"]);
    make?.click();
    await sleep(300);
    return { offered: Boolean(make), writes };
  `);
  assert.deepEqual(result, { offered: true, writes: [] });
});

test("the search model page offers no form to test after its own read fails", async (t) => {
  const result = await run(t, 'import EmbeddingSettings from "./src/components/settings/EmbeddingSettings";', `
    let probes = 0;
    Object.defineProperty(answers, "ai_embedding_probe", { enumerable: true, get: () => { probes += 1; return { ok: true }; } });
    answers.ai_vector_retrieval_status = { available: false, reason: "requires_compatible_provider" };
    render(<EmbeddingSettings />);
    await sleep(500);
    const before = { inputs: document.querySelectorAll("input").length, probes, writes: [...writes] };
    stored = { ai_embedding_endpoint: "http://stored.example/v1/embeddings" };
    failing = false;
    button(en["common.retry"]).click();
    await sleep(500);
    const shown = [...document.querySelectorAll("input")].some((i) => i.value === stored.ai_embedding_endpoint);
    return { before, shown };
  `);
  assert.deepEqual(result, { before: { inputs: 0, probes: 0, writes: [] }, shown: true });
});

test("the speech page shows no controls after a failed read, and retry shows the stored rate", async (t) => {
  const result = await run(t, 'import SpeechSettings from "./src/components/settings/SpeechSettings";', `
    answers.speech_voice_options = { options: [] };
    answers.speech_cache_stats = { bytes: 0, files: 0 };
    render(<SpeechSettings showSavedToast={() => {}} />);
    await sleep(500);
    const before = document.querySelector('input[type="range"]');
    before?.dispatchEvent(new KeyboardEvent("keyup", { key: "Tab", bubbles: true }));
    const retry = Boolean(button("Retry"));
    button("Retry")?.click();
    await sleep(300);
    const afterFailedRetry = { slider: Boolean(document.querySelector('input[type="range"]')), retry: Boolean(button("Retry")) };
    stored = { speech_rate: "1.3" };
    failing = false;
    button("Retry")?.click();
    await sleep(500);
    const slider = document.querySelector('input[type="range"]');
    return { shownBefore: Boolean(before), retry, afterFailedRetry, value: slider?.value ?? null, writes };
  `);
  assert.deepEqual(result, { shownBefore: false, retry: true, afterFailedRetry: { slider: false, retry: true }, value: "1.3", writes: [] });
});
