import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";

import { effectiveSpoilerGuardEnabled } from "../src/hooks/aiChatRouting.ts";
import { deriveBookIndexNotice, deriveIndexMenuStatus } from "../src/components/index-state.ts";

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
    return collectText(props.children);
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
  }
  return out;
}

async function loadMessageBubbleComponent() {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL("../src/components/MessageBubble.tsx", import.meta.url))],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    plugins: [{
      name: "message-bubble-test-boundaries",
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path, kind }) => {
          if (kind === "entry-point") return undefined;
          return { path, namespace: "mock" };
        });
        builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => {
          if (path === "react") {
            return {
              contents: `
                export const memo = (component) => component;
                export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];
                export const useEffect = () => {};
                export const useRef = (val) => ({ current: val });
                export const useSyncExternalStore = (_sub, snap) => snap();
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
          if (path === "./icons.ts") {
            return {
              contents: `
                const Icon = () => null;
                export const AlertTriangle = Icon;
                export const ChevronRight = Icon;
                export const Loader2 = Icon;
                export const Quote = Icon;
              `,
            };
          }
          if (path === "../utils/aiFailure") {
            return {
              contents: `
                export const aiFailureOf = () => ({});
                export const aiFailureSentence = () => "";
                export const isAiFailureContent = () => false;
                export const isLocalService = () => false;
                export const parseAiFailure = () => null;
                export const serviceNameOf = () => "";
                export const spaceCjkLatin = (s) => s;
              `,
            };
          }
          if (path === "./citation-markers") {
            return {
              contents: `
                export const citedSourcesInContent = () => [];
                export const quotedSourcesInContent = () => [];
              `,
            };
          }
          if (path === "./quote-label") {
            return { contents: 'export const quoteLabel = (t, quote) => quote.kind === "reply" ? "label" : undefined;' };
          }
          if (path === "./AliasDisclosure") {
            return {
              contents: `
                export const AliasDisclosureLine = () => null;
                export const AliasResolutionFooter = () => null;
              `,
            };
          }
          return {
            contents: "export default function Stub({ children }) { return children ?? null; }",
          };
        });
      },
    }],
  });
  const mod = { exports: {} as Record<string, unknown> };
  runInNewContext(bundled.outputFiles[0].text, { module: mod, exports: mod.exports });
  return mod.exports.default as (props: Record<string, unknown>) => VNode;
}

test("effectiveSpoilerGuardEnabled uses the single global switch and ignores legacy per-book rows", () => {
  assert.equal(effectiveSpoilerGuardEnabled({}), true);
  assert.equal(effectiveSpoilerGuardEnabled({ ai_spoiler_guard: "true" }), true);
  assert.equal(effectiveSpoilerGuardEnabled({ ai_spoiler_guard: "false" }), false);
  // Legacy per-book overrides must never shadow the global switch in either direction.
  assert.equal(
    effectiveSpoilerGuardEnabled({ ai_spoiler_guard: "true", book_spoiler_guard_book1: "off" }),
    true,
  );
  assert.equal(
    effectiveSpoilerGuardEnabled({ ai_spoiler_guard: "false", book_spoiler_guard_book1: "on" }),
    false,
  );
  assert.equal(
    effectiveSpoilerGuardEnabled({ book_spoiler_guard_book1: "off" }),
    true,
  );
});

test("deriveBookIndexNotice covers missing, building/chunk, failed, and unsupported states cleanly", () => {
  assert.equal(deriveBookIndexNotice("ready", null), null);
  assert.equal(deriveBookIndexNotice(undefined, null), null);
  assert.equal(deriveBookIndexNotice("missing", null), "missing");
  assert.equal(deriveBookIndexNotice("building", null), "building");
  assert.equal(deriveBookIndexNotice("failed", null), "failed");
  assert.equal(deriveBookIndexNotice("unsupported", null), "unsupported");

  assert.equal(
    deriveBookIndexNotice("missing", { state: "running", phase: "chunk" }),
    "building",
  );
  assert.equal(
    deriveBookIndexNotice("missing", { state: "running", phase: "context" }),
    null,
  );
  assert.equal(
    deriveBookIndexNotice("missing", { state: "running", phase: "embed" }),
    null,
  );
});

test("deriveIndexMenuStatus shows subtle status only for missing/failed/building states", () => {
  assert.equal(deriveIndexMenuStatus("ready", null), null);
  assert.equal(deriveIndexMenuStatus("unsupported", null), null);
  assert.equal(deriveIndexMenuStatus("missing", null), "missing");
  assert.equal(deriveIndexMenuStatus("failed", null), "missing");
  assert.equal(deriveIndexMenuStatus("building", null), "building");
  assert.equal(
    deriveIndexMenuStatus("missing", { state: "running", phase: "chunk" }),
    "building",
  );
});

test("MessageBubble shows indexPending notice and offers whole-book re-answer once index is ready", async () => {
  const MessageBubble = await loadMessageBubbleComponent();
  const pendingMsg = {
    id: "m1",
    dbId: "db-1",
    role: "assistant",
    content: "这是一条在索引未就绪时生成的回答。",
    route: "generic_retrieval",
    indexPending: true,
  };

  // While index is not ready yet: notice appears, re-answer button does NOT.
  const whileBuilding = MessageBubble({
    msg: pendingMsg,
    messages: [pendingMsg],
    streaming: false,
    indexReady: false,
    onReanswerWithIndex: () => {},
  });
  const pendingRowBuilding = findNodes(whileBuilding, (n) => "data-ai-index-pending" in (n.props ?? {}));
  assert.equal(pendingRowBuilding.length, 1);
  assert.match(collectText(pendingRowBuilding[0]), /ai\.indexPending\.notice/);
  assert.doesNotMatch(collectText(pendingRowBuilding[0]), /ai\.indexPending\.reanswer/);

  // Once index becomes ready: re-answer button appears and invokes handler with msg.id.
  const reanswered: string[] = [];
  const onceReady = MessageBubble({
    msg: pendingMsg,
    messages: [pendingMsg],
    streaming: false,
    indexReady: true,
    onReanswerWithIndex: (id: string) => reanswered.push(id),
  });
  const pendingRowReady = findNodes(onceReady, (n) => "data-ai-index-pending" in (n.props ?? {}));
  assert.equal(pendingRowReady.length, 1);
  assert.match(collectText(pendingRowReady[0]), /ai\.indexPending\.notice/);
  const buttons = findNodes(pendingRowReady[0], (n) => n.type === "button");
  assert.equal(buttons.length, 1);
  assert.equal(collectText(buttons[0]), "ai.indexPending.reanswer");
  (buttons[0].props?.onClick as () => void)();
  assert.deepEqual(reanswered, ["m1"]);
});
