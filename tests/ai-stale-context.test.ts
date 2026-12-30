import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import type { LearningCardResult } from "../src/components/learning-card/types.ts";

const readRepo = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

interface VNode {
  type: unknown;
  props?: Record<string, unknown>;
}

function collectText(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (typeof node === "object" && "props" in (node as VNode)) {
    const props = (node as VNode).props ?? {};
    return [collectText(props.children), collectText(props.above)].filter(Boolean).join("\n");
  }
  return "";
}

function findNodes(node: unknown, predicate: (vnode: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, predicate, out);
    return out;
  }
  if ("type" in (node as VNode)) {
    const vnode = node as VNode;
    if (predicate(vnode)) out.push(vnode);
    const props = vnode.props ?? {};
    if (props.children !== undefined) findNodes(props.children, predicate, out);
    if (props.above !== undefined) findNodes(props.above, predicate, out);
  }
  return out;
}

async function loadAiPanelHarness() {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL("../src/components/AiPanel.tsx", import.meta.url))],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    plugins: [{
      name: "ai-panel-test-boundaries",
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path, kind }) => {
          if (kind === "entry-point") return undefined;
          return { path, namespace: "mock" };
        });
        builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => {
          if (path === "react") {
            return {
              contents: `
                export const { useState, useRef, useCallback, useEffect } = globalThis.host;
                export const memo = (component) => component;
              `,
            };
          }
          if (path === "react/jsx-runtime") {
            return {
              contents: `
                const create = (type, props, key) => ({
                  type,
                  props: key !== undefined ? { ...(props ?? {}), key } : { ...(props ?? {}) },
                });
                export const jsx = create;
                export const jsxs = create;
                export const Fragment = "Fragment";
              `,
            };
          }
          if (path === "react-i18next") {
            return { contents: "export const useTranslation = () => ({ t: (key) => key });" };
          }
          if (path === "./presence") {
            return { contents: "export const Presence = ({ children }) => children ?? null;" };
          }
          if (path === "./layer-stack") {
            return { contents: "export const pushKeyLayer = () => () => {};" };
          }
          if (path === "./icons.ts") {
            return {
              contents: `
                const Icon = () => null;
                export const BookOpen = Icon;
                export const Check = Icon;
                export const Database = Icon;
                export const AiMark = Icon;
                export const MoreHorizontal = Icon;
                export const Pencil = Icon;
                export const Plus = Icon;
                export const ChevronDown = Icon;
                export const ChevronUp = Icon;
                export const Trash2 = Icon;
                export const X = Icon;
              `,
            };
          }
          if (path === "./composer/ChatComposer") {
            return {
              contents: `
                export default function ChatComposer() { return null; }
                export function MenuButton() { return null; }
                export function MenuHeading() { return null; }
                export function MenuRow() { return null; }
              `,
            };
          }
          if (path === "./composer/useJumpToLatest") {
            return { contents: "export const useJumpToLatest = () => ({ far: false, jump: () => {} });" };
          }
          if (path === "./ui/Toggle") {
            return { contents: "export const ToggleTrack = () => null;" };
          }
          if (path === "./composer/composer-prompts") {
            return { contents: 'export const emptyTitleKey = () => "empty"; export const placeholderKey = () => "placeholder";' };
          }
          if (path === "../hooks/useAiChat") {
            return { contents: "export const useAiChat = () => globalThis.host.useAiChat();" };
          }
          if (path === "../hooks/usePinnedQuestionScroll") {
            return {
              contents: `
                export const usePinnedQuestionScroll = () => ({
                  scrollerRef: { current: null },
                  listRef: { current: null },
                  questionAnchorRef: { current: null },
                  tailSpacerRef: { current: null },
                  lastQuestionIndex: -1,
                  pinLatestQuestion: () => {},
                });
              `,
            };
          }
          if (path === "../utils/timeAgo") {
            return { contents: 'export const timeAgo = () => "just now";' };
          }
          if (path === "./MessageBubble" || path === "./IndexManagerModal" || path === "./ui/Spinner") {
            return { contents: "export default function Stub() { return null; }" };
          }
          if (path === "../hooks/useCoarsePointer") {
            return { contents: "export const useCoarsePointer = () => false;" };
          }
          if (path === "../hooks/useIsNarrow") {
            return { contents: "export const useIsNarrow = () => false;" };
          }
          if (path === "../hooks/usePanelTextSelection") {
            return { contents: "export const usePanelTextSelection = () => ({ selectionProps: {} });" };
          }
          if (path === "./chat-input-keys") {
            return { contents: 'export const chatSendHintKey = () => "hint"; export const isSendKey = () => false;' };
          }
          if (path === "./command-palette/palette-model") {
            return { contents: "export const isPaletteRowActivation = () => false;" };
          }
          if (path === "../services/platform") {
            return { contents: 'export const platform = { id: "macos" };' };
          }
          if (path === "./quote-label") {
            return { contents: 'export const quoteLabel = (t, quote) => quote.kind === "reply" ? "label" : undefined;' };
          }
          if (path === "../hooks/useReadingTrail") {
            return { contents: "export const useReadingTrail = () => undefined;" };
          }
          if (path === "../services/reading-trail") {
            return { contents: `
              export const clearReadingTrail = () => {};
              export const takeReadingTrail = () => undefined;
              export const restoreReadingTrail = () => {};
            ` };
          }
          if (path === "../hooks/aiChatRouting") {
            return { contents: 'export const passageRoute = () => "attach";' };
          }
          return { contents: "export default {};" };
        });
      },
    }],
  });

  const slots: unknown[] = [];
  const pending: (() => void)[] = [];
  const effects: (() => void)[] = [];
  let cursor = 0;

  let currentChatId = "chat-1";
  const loadedChatIds: string[] = [];
  const sentCalls: unknown[][] = [];

  const memo = (value: unknown, deps: unknown[]) => {
    const index = cursor++;
    const previous = slots[index] as { value: unknown; deps: unknown[]; cleanup?: () => void } | undefined;
    const changed = !previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]));
    if (changed) slots[index] = { ...previous, value, deps };
    return { index, changed, value: (slots[index] as { value: unknown }).value };
  };

  const host = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) {
        slots[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      return [slots[index], (value: unknown) => pending.push(() => {
        slots[index] = typeof value === "function"
          ? (value as (prev: unknown) => unknown)(slots[index])
          : value;
      })];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      return slots[index] ??= { current: initial };
    },
    useCallback: (callback: unknown, deps: unknown[]) => memo(callback, deps).value,
    useEffect(callback: () => unknown, deps: unknown[]) {
      const { index, changed } = memo(callback, deps);
      if (changed) {
        effects.push(() => {
          const slot = slots[index] as { cleanup?: () => void };
          slot.cleanup?.();
          slot.cleanup = callback() as (() => void) | undefined;
        });
      }
    },
    useAiChat() {
      return {
        messages: [],
        streaming: false,
        send: async (...args: unknown[]) => {
          sentCalls.push(args);
          return true;
        },
        retryWithWholeBook: () => {},
        retryFailed: () => {},
        reanswerWithOverview: () => {},
        continueAnswer: () => {},
        swapAlias: () => {},
        cancel: () => {},
        initialize: async () => {},
        chatId: currentChatId,
        chats: [
          { id: "chat-1", title: "Chapter 1 chat", updated_at: 1000 },
          { id: "chat-2", title: "Chapter 2 chat", updated_at: 2000 },
        ],
        titling: false,
        initializing: false,
        groundingStatus: null,
        summaryProgress: null,
        bookAiState: null,
        newPassageStartsNewChat: false,
        newPassageStartsNewChatWhileOpen: false,
        resumeChatAtSamePassage: false,
        summariesAuto: false,
        spoilerGuardEnabled: false,
        setSpoilerGuardEnabled: async () => {},
        prepareBookOverview: async () => {},
        loadChat: async (id: string) => {
          loadedChatIds.push(id);
          currentChatId = id;
        },
        findChatIdByContextCfi: async () => undefined,
        deleteChat: async () => {},
        renameChat: async () => {},
        reset: async () => {},
      };
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    host,
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
  });

  const AiPanel = mod.exports.default as (props: Record<string, unknown>) => VNode;

  const render = (props: Record<string, unknown>) => {
    let tree: VNode;
    // Drain state updates scheduled by effects until settled.
    let guard = 0;
    do {
      pending.splice(0).forEach((fn) => fn());
      cursor = 0;
      tree = AiPanel(props);
      effects.splice(0).forEach((fn) => fn());
      guard += 1;
    } while (pending.length > 0 && guard < 10);
    return tree;
  };

  return { render, loadedChatIds, sentCalls };
}

test("formatLearningCardAnalysis formats lookup results into clean plain text lines without JSON or empty fields", async () => {
  const { formatLearningCardAnalysis } = await import("../src/components/learning-card/ai-summary.ts") as {
    formatLearningCardAnalysis: (result: LearningCardResult & { provenance?: Record<string, string> }) => string | undefined;
  };

  const fullResult: LearningCardResult & { provenance?: Record<string, string> } = {
    version: 1,
    kind: "word",
    sourceText: "render",
    complete: true,
    provenance: { profileId: "p1", provider: "openai", model: "gpt-4.1" },
    modules: {
      word_info: {
        summary: "render",
        meta: ["/ˈrendə(r)/", "verb", "base form"],
        details: ["原形：render"],
      },
      context_meaning: {
        summary: "换一种形式重新表达",
        details: ["这里指把原文的内容重新做出来，而不只是把词换掉。"],
      },
      common_senses: {
        summary: "本文用的是第一个义项。",
        items: [{
          title: "表达；译出",
          text: "把内容换成另一种语言、媒介或表现形式。",
          examples: [{
            source: "She rendered the poem into English.",
            target: "她把这首诗译成了英文。",
          }],
        }],
      },
    },
  };

  const summary = formatLearningCardAnalysis(fullResult);
  assert.ok(summary, "summary must be returned for a populated lookup result");
  const lines = summary!.split("\n");
  assert.equal(lines.length, 4, "expected word, pronunciation, meaning, and example each on one line");
  assert.match(lines[0], /render/);
  assert.match(lines[1], /\/ˈrendə\(r\)\//);
  assert.match(lines[2], /换一种形式重新表达/);
  assert.match(lines[3], /She rendered the poem into English\./);

  // Must not leak JSON syntax or internal/schema field names.
  assert.equal(summary!.includes("{"), false);
  assert.equal(summary!.includes("}"), false);
  assert.equal(summary!.includes('"'), false);
  for (const internalName of [
    "version",
    "kind",
    "sourceText",
    "modules",
    "complete",
    "provenance",
    "context_meaning",
    "word_info",
    "common_senses",
  ]) {
    assert.equal(summary!.includes(internalName), false, `must not leak internal field ${internalName}`);
  }

  // Sparse card: missing pronunciation and examples must not produce empty lines or labels.
  const sparseResult: LearningCardResult = {
    version: 1,
    kind: "word",
    sourceText: "resilience",
    modules: {
      word_info: { summary: "", meta: [], details: [] },
      context_meaning: { summary: "韧性；恢复力" },
    },
  };
  const sparseSummary = formatLearningCardAnalysis(sparseResult);
  assert.ok(sparseSummary);
  const sparseLines = sparseSummary!.split("\n");
  assert.equal(sparseLines.length, 2, "empty pronunciation and example fields must be omitted");
  assert.match(sparseLines[0], /resilience/);
  assert.match(sparseLines[1], /韧性；恢复力/);
  assert.doesNotMatch(sparseSummary!, /Pronunciation|Example/i);

  // Pronunciation placed in details and fallback meaning from target_translation.
  const detailsPhoneticResult: LearningCardResult = {
    version: 1,
    kind: "word",
    sourceText: "reuniting",
    modules: {
      word_info: {
        summary: "reuniting 是 reunite 的现在分词形式",
        details: ["发音：/ˌriːjuːˈnaɪtɪŋ/"],
      },
      target_translation: { summary: "重聚" },
    },
  };
  const fallbackSummary = formatLearningCardAnalysis(detailsPhoneticResult);
  assert.ok(fallbackSummary);
  assert.match(fallbackSummary!, /\/ˌriːjuːˈnaɪtɪŋ\//);
  assert.match(fallbackSummary!, /重聚/);

  // Completely empty result yields undefined rather than blank text.
  assert.equal(
    formatLearningCardAnalysis({ version: 1, kind: "word", sourceText: "   ", modules: {} }),
    undefined,
  );
});

test("AiPanel clears pendingQuotes when switching to another conversation via handleSelectChat", async () => {
  const harness = await loadAiPanelHarness();
  const staleQuote = "Stale passage pinned in chapter 1";

  // 1. Mount with an attached quote (no CFI -> attached immediately to pendingQuotes).
  let tree = harness.render({
    active: true,
    bookId: "book-1",
    context: { text: staleQuote },
    onContextConsumed: () => {},
  });
  assert.match(collectText(tree), /Stale passage pinned in chapter 1/, "pending quote must appear before switching chats");

  // 2. Open the chat picker dropdown (pass context: undefined now that it was consumed).
  const propsWithoutContext = { active: true, bookId: "book-1" };
  tree = harness.render(propsWithoutContext);
  const titleButton = findNodes(
    tree,
    (node) => node.type === "button" && collectText(node).includes("Chapter 1 chat"),
  )[0];
  assert.ok(titleButton && typeof titleButton.props?.onClick === "function", "chat picker trigger button must exist");
  (titleButton.props!.onClick as () => void)();

  // 3. Select another historical chat ("chat-2").
  tree = harness.render(propsWithoutContext);
  const secondChatButton = findNodes(
    tree,
    (node) => node.type === "button" && collectText(node).includes("Chapter 2 chat"),
  )[0];
  assert.ok(secondChatButton && typeof secondChatButton.props?.onClick === "function", "second chat row must exist");
  (secondChatButton.props!.onClick as () => void)();

  // 4. Verify loadChat was called and the stale quote is gone from UI and from subsequent sends.
  tree = harness.render(propsWithoutContext);
  assert.deepEqual(harness.loadedChatIds, ["chat-2"]);
  assert.doesNotMatch(
    collectText(tree),
    /Stale passage pinned in chapter 1/,
    "pendingQuotes must be cleared after switching conversations",
  );

  const composer = findNodes(
    tree,
    (node) => typeof node.type === "function" && (node.type as { name?: string }).name === "ChatComposer",
  )[0];
  assert.ok(composer, "ChatComposer must be rendered");
  (composer.props!.onChange as (v: string) => void)("New question in chat 2");
  tree = harness.render(propsWithoutContext);
  const composerAfterInput = findNodes(
    tree,
    (node) => typeof node.type === "function" && (node.type as { name?: string }).name === "ChatComposer",
  )[0];
  (composerAfterInput.props!.onSend as () => void)();

  assert.equal(harness.sentCalls.length, 1);
  const [, sentContext, , , options] = harness.sentCalls[0] as [
    string,
    string | undefined,
    string | undefined,
    string | undefined,
    { contexts?: unknown[] },
  ];
  assert.equal(sentContext, undefined, "switching chats must not carry the previous chat's pending quote into send()");
  assert.equal(options.contexts?.length, 0);
});

test("Reader clears stashed selection on chapter switch, not on a reflow", async () => {
  const { clearStashedSelection } = await import("../src/pages/reader/stashed-selection.ts") as {
    clearStashedSelection: (ref: { current: { text: string; cfi?: string; focusWord?: string } | undefined }) => void;
  };

  const ref: { current: { text: string; cfi?: string; focusWord?: string } | undefined } = {
    current: { text: "ephemeral", cfi: "epubcfi(/6/2!/4/2)", focusWord: "ephemeral" },
  };
  assert.equal(ref.current?.text, "ephemeral");
  clearStashedSelection(ref);
  assert.equal(ref.current, undefined, "stashed selection must be undefined after clearing on location change");

  const readerSource = await readRepo("src/pages/Reader.tsx");
  // Not on every relocate: docking the AI panel on a wide touch screen reflows
  // the page, and the quote must survive into the composer it opens.
  assert.doesNotMatch(
    readerSource,
    /const handleLocationChanged = useCallback\(\(\) => \{\s*clearStashedSelection\(stashedSelectionRef\);/,
  );
  // Chapter / section / book changes must clear stashedSelectionRef.
  assert.match(
    readerSource,
    /useEffect\(\(\) => \{\s*clearStashedSelection\(stashedSelectionRef\);\s*\}, \[bookId, currentSectionIndex, currentChapterIndex\]\);/,
  );
});

test("LearningCardController ask_ai sends cleaned plain-text summary and focusWord instead of raw JSON", async () => {
  const [controller, reader] = await Promise.all([
    readRepo("src/components/learning-card/LearningCardController.tsx"),
    readRepo("src/pages/Reader.tsx"),
  ]);

  assert.doesNotMatch(
    controller,
    /action === "ask_ai"[\s\S]{0,240}JSON\.stringify\(result\)/,
    "ask_ai must not pass JSON.stringify(result) to onAskAi",
  );
  assert.match(
    controller,
    /action === "ask_ai"[\s\S]{0,260}formatLearningCardAnalysis\(result\)/,
    "ask_ai must pass formatLearningCardAnalysis(result)",
  );
  assert.match(
    controller,
    /action === "ask_ai"[\s\S]{0,300}focusWordFor\(/,
    "ask_ai must pass focusWordFor(...) to onAskAi",
  );
  assert.match(
    reader,
    /onAskAi=\{\(quote, cfi, analysis, source, sentenceContext, focusWord\) => \{[\s\S]*?focusWord: focusWord \?\? focusWordFor\(quote\)/,
    "Reader must accept and forward focusWord from LearningCardController.onAskAi",
  );
});
