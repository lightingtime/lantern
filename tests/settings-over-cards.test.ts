// @browser-test
import assert from "node:assert/strict";
import test from "node:test";
import { runSettingsFixture as run } from "./settings-fixture-helper.ts";

/** Settings, the onboarding card and a book's opening card share one window: whoever is asked for last must not end up behind. */
const IMPORTS = `
  import { MemoryRouter } from "react-router";
  import BookOpenGateProvider, { useBookOpenGate } from "./src/components/BookOpenGateProvider";
  import OnboardingCard from "./src/components/onboarding/OnboardingCard";
  import SettingsHost from "./src/components/SettingsHost";
  import { noteSettingsOpen, openSettings, openSettingsToConnect, takeConnectRequest } from "./src/components/settings-open";
  // The fixture has no stylesheet; this is the one rule the cards rely on here.
  document.head.append(Object.assign(document.createElement("style"), { textContent: ".hidden { display: none }" }));
  function Opener() {
    window.requestOpen = useBookOpenGate();
    return null;
  }
  const App = () => (
    <MemoryRouter><BookOpenGateProvider><Opener /><OnboardingCard /><SettingsHost /></BookOpenGateProvider></MemoryRouter>
  );
  const visible = (text) => [...document.querySelectorAll('[role="dialog"]')]
    .some((dialog) => dialog.offsetWidth > 0 && dialog.innerText.includes(text));
  const escape = async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await sleep(400);
  };
`;

test("a service picked in onboarding opens in Settings, in front, and onboarding comes back after", async (t) => {
  const result = await run(t, IMPORTS, `
    failing = false;
    render(<App />);
    await sleep(400);
    button(en["onboarding.step1.nextRecommended"]).click();
    await sleep(200);
    button(en["onboarding.skip"]).click();
    await sleep(200);
    button(en["onboarding.step3.altOthers"]).click();
    await sleep(100);
    [...document.querySelectorAll("div.justify-between")].filter((row) => row.textContent.includes("LM Studio")).at(-1).querySelector("button").click();
    await sleep(800);
    const last = en["onboarding.progress.last"];
    const inSettings = { service: visible("LM Studio"), onboarding: visible(last) };
    for (let i = 0; i < 5 && !visible(last); i += 1) await escape();
    return { inSettings, after: visible(last), settings: visible(en["settings.title"]) };
  `);
  assert.deepEqual(result, { inSettings: { service: true, onboarding: false }, after: true, settings: false });
});

test("a picked service opens from the page Settings was first linked to, and is dropped when Settings closes", async (t) => {
  const result = await run(t, IMPORTS, `
    failing = false;
    stored = { onboarding_state: "done", passive_vocab_enabled: "true" };
    render(<App />);
    await sleep(300);
    openSettings({ section: "services", view: "models" });
    await sleep(600);
    button(en["settings.general.title"]).click();
    await sleep(300);
    const onGeneral = visible(en["settings.onboarding.replayButton"]);
    openSettingsToConnect("lmstudio");
    await sleep(600);
    const service = visible("LM Studio");
    openSettings({ section: "services", view: "models" });
    await sleep(300);
    const undisturbed = visible("LM Studio");
    openSettingsToConnect("openai");
    noteSettingsOpen(false);
    return { onGeneral, service, undisturbed, left: takeConnectRequest() };
  `);
  assert.deepEqual(result, { onGeneral: true, service: true, undisturbed: true, left: null });
});

test("a working service explains itself once, whatever this pane believes was stored", async (t) => {
  const pass = async (shown: string | undefined) => run(t, IMPORTS, `
    failing = false;
    stored = { onboarding_state: "done", passive_vocab_enabled: "true", ...${JSON.stringify(shown ? { auto_analysis_intro_shown: shown } : {})} };
    const profile = { id: "p1", label: "Demo", provider: "custom", model: "m1", base_url: "https://example.invalid", enabled: true, priority: 0, auth_mode: "api_key", state: "active", temperature: null };
    answers.ai_list_profiles = [profile];
    answers.ai_list_credentials = [{ id: "c1", profile_id: "p1", enabled: true, state: "active", label: "", priority: 0 }];
    answers.ai_test_profile = { success: true, attempts: [], latency_ms: 1, attempt_count: 1 };
    answers.auto_analysis_console = { jobs: [{ id: "pregloss", enabled: true }] };
    render(<App />);
    await sleep(300);
    openSettings({ section: "services", view: "models" });
    await sleep(600);
    [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Demo")).click();
    await sleep(200);
    button(en["settings.models.checkAll"]).click();
    await sleep(400);
    await escape();
    return { shown: visible(en["onboarding.autoAnalysis.title"]), written: writes.filter(([key]) => key === "auto_analysis_intro_shown") };
  `);
  assert.deepEqual(await pass(undefined), { shown: true, written: [["auto_analysis_intro_shown", "pending"]] });
  assert.deepEqual(await pass("true"), { shown: false, written: [] });
});

test("onboarding replayed from Settings stays in front of it; a book's card waits for Settings", async (t) => {
  const result = await run(t, IMPORTS, `
    failing = false;
    stored = { onboarding_state: "done", passive_vocab_enabled: "true" };
    render(<App />);
    await sleep(300);
    openSettings("general");
    await sleep(600);
    window.requestOpen({ id: "b1", title: "Bleak House", author: "Charles Dickens", status: "unread", format: "epub", progress: 0, available: true });
    await sleep(400);
    const during = visible("Bleak House");
    button(en["settings.onboarding.replayButton"]).click();
    await sleep(600);
    const replayed = visible(en["onboarding.step1.title"]);
    for (let i = 0; i < 6 && !visible(en["onboarding.progress.last"]); i += 1) await escape();
    await escape();
    const settingsStill = visible(en["settings.onboarding.replayButton"]);
    await escape();
    await sleep(300);
    return { during, replayed, settingsStill, after: visible("Bleak House") };
  `);
  assert.deepEqual(result, { during: false, replayed: true, settingsStill: true, after: true });
});

test("what runs on its own stays explained across tabs until the reader answers", async (t) => {
  const result = await run(t, IMPORTS, `
    failing = false;
    stored = { onboarding_state: "done", passive_vocab_enabled: "true", auto_analysis_intro_shown: "pending" };
    answers.auto_analysis_console = { jobs: [{ id: "pregloss", enabled: true }] };
    render(<App />);
    await sleep(300);
    openSettings({ section: "services", view: "models" });
    await sleep(600);
    const title = en["onboarding.autoAnalysis.title"];
    const first = visible(title);
    openSettings({ section: "services", view: "discussion" });
    await sleep(400);
    const away = visible(title);
    openSettings({ section: "services", view: "models" });
    await sleep(500);
    const back = visible(title);
    button(en["onboarding.autoAnalysis.accept"]).click();
    await sleep(300);
    return { first, away, back, after: visible(title), written: writes.filter(([key]) => key === "auto_analysis_intro_shown") };
  `);
  assert.deepEqual(result, { first: true, away: false, back: true, after: false, written: [["auto_analysis_intro_shown", "true"]] });
});
