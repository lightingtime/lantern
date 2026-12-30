// In-page half of the real-app check of Chinese-book weave (中文书里换英文词).
// It runs inside the app's own webview and asks nothing of the page but what
// a reader sees: a Chinese book on the shelf, a few words in it swapped for
// English, the Chinese shown small above a new word the first time only, and
// the word menu a tap on a swapped word opens.
//
// Windows (scripts/e2e-weave.mjs) evaluates this file over WebView2's
// DevTools port and calls the steps one by one, tapping with real input.
// macOS (scripts/e2e-weave-macos.sh) has no DevTools for WKWebView, so its
// CI-only build carries this file with `window.__LANTERN_WEAVE_E2E.auto` set
// (scripts/e2e-weave-inject.mjs) and the steps run by themselves, reporting
// through the app log (`log_webview_warning`, scope `e2e-weave`).
//
// `window.__LANTERN_WEAVE_E2E.expected` is what the stand-in AI service
// answers (tests/fixtures/e2e/weave-answer.json, rows of [Chinese, English,
// lemma, level, guess]): every swap drawn must be one of those pairs.
// `vocab` names the English words the seeding put in the vocabulary book;
// they must never carry the Chinese.
//
// Real-model mode (`LANTERN_E2E_ANTHROPIC_API_KEY=… scripts/e2e-weave-macos.sh`,
// seeded by `e2e_weave_real_phase`): the background AI profile is
// `e2e-real-relay`, the answers come from a real model, so the checks are
// structural only. Nothing is compared with the fixture's answer list;
// instead the swaps of each section must stay within the default budget
// (3% of its estimated words, plus the first-time hints, plus a little
// slack for rounding) and under a 10% share, and the waits are longer.
//
// Two books, the same contract for both:
//   epub  swaps inside the chapter's foliate frame;
//   text  swaps in the main document, inside `.text-book-reader`.
// A swap is `span[data-weave]` with the English in `data-weave-text` and as
// real text in its `span[data-weave-en]` (outside CFIs: `data-cfi-ignore`);
// the Chinese stays beside it in `span[data-weave-hidden]`, shrunk to nothing; a first-time hint is `data-weave-gloss`, drawn by
// `::after`. A tap opens the word menu (`[role="menu"]`) on the English, with
// the Chinese it replaced in `[data-menu-gloss]`; copying gives the English.
(() => {
  if (window.__lanternWeaveE2E) return;
  const config = window.__LANTERN_WEAVE_E2E ?? {};
  const expected = new Map((config.expected ?? []).map(([quote, english, lemma]) => [quote, { english, lemma }]));
  const vocab = new Set((config.vocab ?? []).map((word) => word.toLowerCase()));
  const realSetTimeout = window.setTimeout.bind(window);
  const sleep = (ms) => new Promise((done) => realSetTimeout(done, ms));
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const r1 = (value) => Math.round(value * 10) / 10;
  const STORY = "林舟";
  // The profile `e2e_weave_real_phase` seeds; `steps.mode` looks for it.
  const REAL_PROFILE = "e2e-real-relay";
  // `weaveBudget` in src/components/weave.ts at its default share.
  const DEFAULT_PERCENT = 3;
  const HAN_CHARS_PER_WORD = 1.6;
  const BUDGET_SLACK = 2;
  const MAX_SHARE = 0.1;
  let real = Boolean(config.real);

  async function waitFor(check, what, ms = 60_000) {
    const end = Date.now() + ms;
    for (;;) {
      let value = null;
      try {
        value = check();
      } catch {
        // not there yet
      }
      if (value) return value;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(250);
    }
  }

  const SWAP = "span[data-weave]";
  // A tap on a swap opens the ordinary word menu, with the Chinese it
  // replaced as the line under the dictionary (`[data-menu-gloss]`).
  const BUTTONS = {
    know: ["我会了", "I know it"],
    collect: ["加入生词本", "Add to vocabulary"],
  };
  const buttonLabel = (button) => (button.getAttribute("aria-label") || button.innerText).trim();
  const matches = (label, names) => names.some((name) => label.startsWith(name));

  /** Every swap of one book, with the frame it sits in (null for the main document). */
  function swapElements(kind) {
    if (kind === "text") {
      return [...document.querySelectorAll(`.text-book-reader ${SWAP}`)].map((element) => ({ element, frame: null }));
    }
    const found = [];
    for (const view of document.querySelectorAll("foliate-view")) {
      for (const { doc } of view.renderer?.getContents?.() ?? []) {
        const frame = doc?.defaultView?.frameElement ?? null;
        for (const element of doc?.querySelectorAll?.(SWAP) ?? []) found.push({ element, frame });
      }
    }
    return found;
  }

  function pageRect(element, frame) {
    const inner = element.getBoundingClientRect();
    const outer = frame ? frame.getBoundingClientRect() : { left: 0, top: 0 };
    return {
      left: r1(outer.left + inner.left),
      top: r1(outer.top + inner.top),
      width: r1(inner.width),
      height: r1(inner.height),
      inner: { x: inner.left + inner.width / 2, y: inner.top + inner.height / 2 },
    };
  }

  const onScreen = (rect) =>
    rect.width > 0 && rect.left >= 0 && rect.top >= 0 && rect.left + rect.width <= innerWidth && rect.top + rect.height <= innerHeight;

  function payload(element) {
    try {
      return JSON.parse(element.getAttribute("data-weave"));
    } catch {
      return null;
    }
  }

  /** The book's own Chinese under a swap: the hidden anchor's text. */
  function chineseOf(element) {
    return element.querySelector("[data-weave-hidden]")?.textContent ?? element.textContent;
  }

  /** A node's text without the English Lantern drew in: the book's own text. */
  function bookText(node) {
    const copy = node.cloneNode(true);
    copy.querySelectorAll?.("[data-weave-en],[data-cfi-ignore]").forEach((child) => child.remove());
    return copy.textContent;
  }

  function describe({ element, frame }) {
    const view = element.ownerDocument.defaultView;
    const en = element.querySelector("[data-weave-en]");
    const enRect = en?.getBoundingClientRect();
    const after = view.getComputedStyle(element, "::after");
    const hidden = element.querySelector("[data-weave-hidden]");
    const rect = pageRect(element, frame);
    const data = payload(element);
    return {
      chinese: chineseOf(element),
      english: element.getAttribute("data-weave-text"),
      gloss: element.getAttribute("data-weave-gloss"),
      lemma: data?.lemma ?? null,
      inVocab: Boolean(data?.inVocab),
      // The English as real text that takes up room on the page.
      drawn: en && enRect && enRect.width > 0 ? en.textContent : "",
      hintDrawn: after.content,
      hintOpacity: Number(after.opacity),
      chineseSize: hidden ? parseFloat(view.getComputedStyle(hidden).fontSize) : null,
      onScreen: onScreen(rect),
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    };
  }

  /**
   * Swaps per section against the default budget and a share cap, for the
   * real model: a section is one chapter document (EPUB) or the text book's
   * reader. Han characters are counted with the swapped Chinese, which stays
   * in the page, as `planWeave` counts them.
   */
  function budgets(kind, swaps) {
    const groups = new Map();
    for (const swap of swaps) {
      const root = kind === "text" ? document.querySelector(".text-book-reader") : swap.element.ownerDocument.body;
      const group = groups.get(root) ?? { count: 0, hints: 0 };
      group.count += 1;
      if (swap.element.hasAttribute("data-weave-gloss")) group.hints += 1;
      groups.set(root, group);
    }
    return [...groups].map(([root, group]) => {
      const han = (root?.textContent.match(/\p{Script=Han}/gu) ?? []).length;
      const words = han / HAN_CHARS_PER_WORD;
      const budget = Math.max(1, Math.round(words * DEFAULT_PERCENT / 100));
      const allowed = Math.min(budget + group.hints + BUDGET_SLACK, Math.max(budget, Math.ceil(words * MAX_SHARE)));
      return { han, words: Math.round(words), budget, hints: group.hints, allowed, count: group.count, within: group.count <= allowed };
    });
  }

  const steps = {};

  /** Whether this run is the real-model one (see the header). */
  steps.mode = async () => {
    if (config.real === undefined) {
      real = (await invoke("get_setting", { key: "ai_background_profile_id" }).catch(() => null)) === REAL_PROFILE;
    }
    return { real };
  };

  steps.books = async () => {
    await waitFor(() => window.__TAURI_INTERNALS__ && document.body?.innerText.trim().length > 0, "the app");
    const page = await invoke("list_books", { limit: 10 });
    return page.books.map((book) => ({ id: book.id, title: book.title, format: book.format }));
  };

  /**
   * Turns pages, with the reader's own key, until the first paragraph of the
   * chapter is on screen. A chapter of a text book starts a new page (#501),
   * so a book opened for the first time shows its title alone.
   */
  async function turnToFirstParagraph() {
    const paragraph = () => document.querySelector(".text-book-reader :is(h2, h3) ~ p");
    for (let turns = 0; turns < 3; turns += 1) {
      const left = paragraph()?.getClientRects()[0]?.left;
      if (left !== undefined && left < innerWidth) return;
      dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await sleep(1500);
    }
  }

  /** Opens the EPUB (`epub`) or the plain-text book (`text`), from the shelf. */
  steps.open = async (kind) => {
    const books = await steps.books();
    const book = books.find((item) => (kind === "epub" ? item.format === "epub" : item.format !== "epub"));
    if (!book) throw new Error(`no ${kind} book on the shelf: ${JSON.stringify(books)}`);
    if (location.pathname !== "/") {
      history.pushState({}, "", "/");
      dispatchEvent(new PopStateEvent("popstate"));
      await sleep(1500);
    }
    history.pushState({}, "", `/reader/${book.id}`);
    dispatchEvent(new PopStateEvent("popstate"));
    if (kind === "epub") {
      await waitFor(() => [...document.querySelectorAll("foliate-view")].some((view) =>
        (view.renderer?.getContents?.() ?? []).some(({ doc }) => doc?.body?.textContent.includes(STORY))), "the EPUB chapter", 90_000);
    } else {
      await waitFor(() => document.querySelector(".text-book-reader")?.textContent.includes(STORY), "the text book", 90_000);
      await turnToFirstParagraph();
    }
    return { book, viewport: { width: innerWidth, height: innerHeight } };
  };

  /**
   * Waits for swaps, then for their number to hold still for two seconds.
   * Returns null, not an error, when none came in `ms`.
   */
  steps.waitForSwaps = async ({ kind, ms = real ? 240_000 : 120_000, settle = real ? 8000 : 2000 }) => {
    const end = Date.now() + ms;
    let count = 0;
    let since = Date.now();
    for (;;) {
      const now = swapElements(kind).length;
      if (now !== count) {
        count = now;
        since = Date.now();
      }
      if (count > 0 && Date.now() - since >= settle) break;
      if (Date.now() > end) {
        if (count === 0) return null;
        break;
      }
      await sleep(250);
    }
    await sleep(500);
    const entries = swapElements(kind);
    const swaps = entries.map(describe);
    const hints = swaps.filter((swap) => swap.gloss);
    const lemmas = new Map();
    for (const swap of hints) lemmas.set(swap.lemma, (lemmas.get(swap.lemma) ?? 0) + 1);
    const empty = (value) => !value || ["", "none", "normal"].includes(value);
    const checks = {
      count: swaps.length,
      onScreen: swaps.filter((swap) => swap.onScreen).length,
      hints: hints.length,
      unknown: swaps.filter((swap) => expected.get(swap.chinese)?.english !== swap.english).map((swap) => `${swap.chinese}=${swap.english}`),
      // WebView2 resolves `attr()` in the computed `content`, WKWebView may not.
      notDrawn: swaps.filter((swap) => !swap.english || empty(swap.drawn) || swap.drawn.trim() !== swap.english.trim()).map((swap) => swap.chinese),
      chineseShowing: swaps.filter((swap) => swap.chineseSize !== 0).map((swap) => `${swap.chinese}:${swap.chineseSize}`),
      hintNotChinese: hints.filter((swap) => swap.gloss !== swap.chinese).map((swap) => `${swap.english}=${swap.gloss}`),
      hintNotDrawn: hints.filter((swap) => empty(swap.hintDrawn)).map((swap) => swap.english),
      hintNotLighter: hints.filter((swap) => !(swap.hintOpacity < 1)).map((swap) => swap.english),
      hintTwice: [...lemmas].filter(([, times]) => times > 1).map(([lemma]) => lemma),
      vocabWithHint: swaps.filter((swap) => (swap.inVocab || vocab.has(swap.english.toLowerCase())) && swap.gloss).map((swap) => swap.english),
      vocabSwapped: swaps.filter((swap) => vocab.has(swap.english.toLowerCase())).map((swap) => swap.english),
    };
    if (real) {
      // Which words the model picks is its business: no answer list.
      checks.real = true;
      checks.unknown = [];
      checks.sections = budgets(kind, entries.map(({ element }) => ({ element })));
      checks.overBudget = checks.sections.filter((section) => !section.within).map((section) => `${section.count}>${section.allowed}`);
    }
    checks.pass = checks.count > 0 && checks.onScreen > 0 && checks.hints > 0 && (real || expected.size > 0)
      && ["unknown", "notDrawn", "chineseShowing", "hintNotChinese", "hintNotDrawn", "hintNotLighter", "hintTwice", "vocabWithHint"]
        .every((key) => checks[key].length === 0)
      && (checks.overBudget ?? []).length === 0;
    return { swaps, checks };
  };

  /**
   * What copying the first paragraph that holds a swap gives (maple 2A,
   * 2026-12-09: copy what the page shows). A real selection and a real `copy`
   * event, read back from the event's clipboard data: the English is in it and
   * the Chinese it replaced is not. The book's own text (`bookText`) is still
   * the original Chinese, so CFIs and ordinals are unchanged.
   */
  steps.copiedText = ({ kind }) => {
    const entry = swapElements(kind)[0];
    if (!entry) return null;
    const block = entry.element.closest("p") ?? entry.element.parentElement;
    const doc = block.ownerDocument;
    const view = doc.defaultView;
    const selection = view.getSelection();
    const range = doc.createRange();
    range.selectNodeContents(block);
    selection.removeAllRanges();
    selection.addRange(range);
    const clipboardData = new view.DataTransfer();
    const event = new view.ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData });
    block.dispatchEvent(event);
    selection.removeAllRanges();
    const text = clipboardData.getData("text/plain");
    const english = entry.element.getAttribute("data-weave-text");
    const chinese = chineseOf(entry.element);
    return {
      text: text.slice(0, 120),
      original: bookText(block).includes(chinese),
      visible: Boolean(text) && text.includes(english) && !text.includes(chinese),
    };
  };

  /** The first swap on screen with a hint (else any), and where to tap it. */
  steps.target = ({ kind }) => {
    const all = swapElements(kind).filter(({ element, frame }) => onScreen(pageRect(element, frame)));
    const entry = all.find(({ element }) => element.hasAttribute("data-weave-gloss")) ?? all[0];
    if (!entry) return null;
    const rect = pageRect(entry.element, entry.frame);
    return {
      chinese: chineseOf(entry.element),
      english: entry.element.getAttribute("data-weave-text"),
      inVocab: Boolean(payload(entry.element)?.inVocab),
      point: { x: r1(rect.left + rect.width / 2), y: r1(rect.top + rect.height / 2) },
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    };
  };

  /** The tap as a click event on the swap (macOS has no input path). */
  steps.tap = ({ kind }) => {
    const target = steps.target({ kind });
    const entry = swapElements(kind).find(({ element }) => chineseOf(element) === target.chinese
      && element.getAttribute("data-weave-text") === target.english);
    const { element } = entry;
    const view = element.ownerDocument.defaultView;
    const { inner } = pageRect(element, entry.frame);
    element.dispatchEvent(new view.MouseEvent("click", {
      bubbles: true, cancelable: true, composed: true, view, clientX: inner.x, clientY: inner.y, button: 0, detail: 1,
    }));
    return target;
  };

  const card = () => [...document.querySelectorAll('[role="menu"]')]
    .find((element) => element.querySelector("[data-menu-gloss]"));

  /** Waits for the word menu and checks it is about the English, shows the Chinese and its buttons. */
  steps.waitForCard = async ({ chinese, english, inVocab }) => {
    const element = await waitFor(card, "the word menu", 15_000);
    await sleep(600);
    const text = element.innerText;
    const gloss = element.querySelector("[data-menu-gloss]")?.innerText ?? "";
    const labels = [...element.querySelectorAll("button")].map(buttonLabel).filter(Boolean);
    const { left, top, width, height } = element.getBoundingClientRect();
    const has = (names) => labels.some((label) => matches(label, names));
    const checks = {
      english: element.getAttribute("aria-label") === english || text.includes(english),
      chinese: gloss.includes(chinese),
      know: inVocab ? !has(BUTTONS.know) : has(BUTTONS.know),
      collect: has(BUTTONS.collect) || inVocab,
      onScreen: onScreen({ left, top, width, height }),
    };
    checks.pass = Object.values(checks).every(Boolean);
    return { text: text.slice(0, 300), labels, rect: { left: r1(left), top: r1(top), width: r1(width), height: r1(height) }, checks };
  };

  steps.closeCard = async () => {
    if (!card()) return true;
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitFor(() => !card(), "the card to close", 5000);
    return true;
  };

  /** What the page holds when a step gives up. */
  steps.probe = () => ({
    path: location.pathname,
    viewport: { width: innerWidth, height: innerHeight },
    foliateViews: document.querySelectorAll("foliate-view").length,
    textBook: Boolean(document.querySelector(".text-book-reader")),
    epubSwaps: swapElements("epub").length,
    textSwaps: swapElements("text").length,
    text: document.body.innerText.slice(0, 300),
  });

  window.__lanternWeaveE2E = steps;
  if (!config.auto) return;

  // macOS: run the whole check by itself. Lines in the app log are the only
  // way out, and `STEP` lines are where the shell takes a screenshot.
  const log = (message) => invoke("log_webview_warning", { scope: "e2e-weave", message }).catch(() => {});
  const hold = async (name, ms = 3000) => {
    await log(`STEP ${name}`);
    await sleep(ms);
  };
  const report = { failures: [] };
  const book = async (kind) => {
    const result = { kind };
    report[kind] = result;
    try {
      result.open = await steps.open(kind);
      await hold(`${kind}-opened`, 1500);
      const swaps = await steps.waitForSwaps({ kind });
      if (!swaps) {
        result.status = "no-swaps";
        result.page = steps.probe();
        await hold(`${kind}-no-swaps`, 2000);
        return;
      }
      Object.assign(result, swaps);
      result.copied = steps.copiedText({ kind });
      await hold(`${kind}-swaps`);
      result.tapped = steps.tap({ kind });
      result.card = await steps.waitForCard(result.tapped);
      await hold(`${kind}-card`);
      if (!swaps.checks.pass) throw new Error(`${kind} swaps: ${JSON.stringify(swaps.checks)}`);
      if (!result.copied?.original || !result.copied?.visible) throw new Error(`${kind} copy: ${JSON.stringify(result.copied)}`);
      if (!result.card.checks.pass) throw new Error(`${kind} card: ${JSON.stringify(result.card.checks)}`);
      await steps.closeCard();
      result.status = "pass";
    } catch (error) {
      result.status = "fail";
      result.page = steps.probe();
      report.failures.push(`${kind}: ${error?.message ?? error}`);
      await hold(`${kind}-failed`, 2000);
    }
  };
  const main = async () => {
    if (location.pathname.startsWith("/reader")) return;
    const mode = await steps.mode();
    await log(mode.real ? "START real" : "START");
    await book("epub");
    await book("text");
    const text = JSON.stringify(report);
    const size = 3500;
    const count = Math.ceil(text.length / size);
    for (let index = 0; index < count; index += 1) {
      await log(`RESULT ${index + 1}/${count} ${text.slice(index * size, (index + 1) * size)}`);
    }
    await log("DONE");
  };
  if (document.readyState === "complete") realSetTimeout(main, 3000);
  else addEventListener("load", () => realSetTimeout(main, 3000));
})();
