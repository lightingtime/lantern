// @browser-test
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { assertSafeTestDataDir } from "../scripts/lib/test-data-guard.mjs";
import { buildHeadlessChromeArgs, findHeadlessChromium } from "./headless-chrome-helper.ts";

/** Runs `script` against the person card with the graph beside it, put together as the reader does. */
async function run(t: { after: (fn: () => void) => void }, script: string, flags: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "lantern-people-graph-"));
  assertSafeTestDataDir(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  await build({
    bundle: true, jsx: "automatic", outfile: join(dir, "fixture.js"), external: ["/foliate-js/*"],
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
    stdin: {
      loader: "tsx", resolveDir: process.cwd(),
      contents: `
        import { useCallback, useState } from "react";
        import { createRoot } from "react-dom/client";
        import { mockIPC } from "@tauri-apps/api/mocks";
        import { emit } from "@tauri-apps/api/event";
        import i18n from "./src/i18n";
        import { SETTINGS_CHANGED_EVENT } from "./src/components/settings-events";
        import ReaderXrayPanel from "./src/components/ReaderXrayPanel";
        import { ReaderPeopleGraph } from "./src/components/people-graph/ReaderPeopleGraph";

        const person = (id) => ({ id, name: id, names: [id] });
        const tie = (id, a, b) => ({
          id, a, b, type: "friend", tieWord: "", kind: "stated", speaker: null, note: null, quote: "quote " + id, chunkId: "c", sectionIndex: 0,
          chunkIndex: 0, charStart: null, charEnd: null, sectionTitle: null, sectionHref: null, change: null,
        });
        const both = [tie("1", "Ann", "Bob"), tie("2", "Bob", "Carl")];
        const settings = { ai_spoiler_guard: "false" };
        const known = (relations, picked = null) => ({
          people: ["Ann", "Bob", "Carl"].map(person), relations, picked, couldBe: [], unread: false, collecting: true,
          scope: settings.ai_spoiler_guard === "false" ? "wholeBook" : "safe",
        });
        // What the graph asks for is answered by hand once \`held\` is set.
        let held = null;
        const asked = [];
        mockIPC((command, args) => {
          if (command === "get_all_settings") return { ...settings };
          if (command === "person_card") return { title: args.entity, scope: args.wholeBook || settings.ai_spoiler_guard === "false" ? "wholeBook" : "safe", intro: { kind: "person", text: "x" }, nothingRead: false, sources: [] };
          if (command === "book_people_relations") {
            // Two people here go by "Sam".
            if (args.picked?.startsWith("Sam")) {
              const sams = [{ id: "Sam (3)", name: "Sam", names: ["Sam"] }, { id: "Sam (9)", name: "Sam", names: ["Sam", "Samuel"] }];
              const sure = args.picked !== "Sam";
              return {
                ...known([tie("1", "Sam (3)", "Ann"), tie("2", "Sam (9)", "Bob")], sure ? args.picked : null),
                people: [...sams, person("Ann"), person("Bob")], couldBe: sure ? [] : sams.map(({ id }) => id),
              };
            }
            if (args.picked) return known(both, args.picked);
            asked.push(args.wholeBook);
            return held ? new Promise((resolve, reject) => held.push({ resolve, reject })) : known(both);
          }
          return null;
        }, { shouldMockEvents: true });

        const readPosition = () => ({ location: null, viewportText: undefined });
        const place = () => null;
        const no = () => false;
        const ann = { text: "Ann", context: "", location: "" };
        let setPicked;
        function Reader() {
          const [picked, pick] = useState(ann);
          const [subject, setSubject] = useState(null);
          const [turnTo, setTurnTo] = useState(null);
          const close = useCallback(() => setSubject(null), []);
          const follow = useCallback((wholeBook) => setSubject((now) => (now && now.wholeBook !== wholeBook ? { ...now, wholeBook } : now)), []);
          setPicked = pick;
          return (
            <div style={{ position: "relative", width: 1200, height: 800 }}>
              <ReaderXrayPanel
                bookId="b" interaction={picked} getCurrentLocation={place} progress={5} onClear={() => pick(null)} onNavigate={no} onNavigateCurrent={no}
                onOpenGraph={(personId, wholeBook) => setSubject({ personId, wholeBook })} onCloseGraph={close} onGraphScope={follow} turnTo={turnTo}
              />
              <ReaderPeopleGraph
                bookId="b" subject={subject} cardWidth={380} readPosition={readPosition} onPointerDownCapture={no} onClose={close}
                onOpenPerson={(name) => setTurnTo({ name })} onShowSentence={async () => false}
              />
            </div>
          );
        }
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const graph = () => document.querySelector('section[aria-label="' + i18n.t("peopleGraph.title") + '"]');
        const press = async (key, within = document) => {
          [...within.querySelectorAll("button")].find((button) => button.textContent === i18n.t(key)).click();
          await sleep(500);
        };
        const centre = () => graph()?.querySelector('[data-person][aria-current="true"]')?.dataset.person;
        const people = () => [...(graph()?.querySelectorAll("[data-person]") ?? [])].map((each) => each.dataset.person).sort();
        const card = () => document.querySelector("aside h2")?.textContent;
        const save = async (values) => { Object.assign(settings, values); await emit(SETTINGS_CHANGED_EVENT, { values }); await sleep(500); };
        (async () => {
          const result = await (async () => {
            createRoot(document.getElementById("app")).render(<Reader />);
            await sleep(800);
            ${script}
          })().catch((error) => String(error));
          document.body.textContent = JSON.stringify(result);
        })();
      `,
    },
  });
  const page = join(dir, "index.html");
  writeFileSync(page, '<!doctype html><meta charset="utf-8"><style>[data-graph-stage] { position: relative; width: 700px; height: 600px }</style><body><div id="app"></div><script src="fixture.js"></script></body>');
  const args = buildHeadlessChromeArgs(join(dir, "profile"))
    .filter((arg) => !arg.startsWith("--remote-debugging-port") && arg !== "about:blank");
  const output = spawnSync(
    findHeadlessChromium(),
    [...args, ...flags, "--window-size=1200,900", "--virtual-time-budget=15000", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(output.status, 0, output.stderr);
  const body = output.stdout.match(/<body[^>]*>([[{"].*[\]}"])<\/body>/s)?.[1];
  assert.ok(body, output.stderr + output.stdout.slice(-1500));
  return JSON.parse(body);
}

test("the graph follows its own picks into the card, and every press starts from the card again", async (t) => {
  const seen = await run(t, `
    await press("readerXray.viewGraph");
    const first = centre();
    graph().querySelector('[data-person="Bob"]').click();
    await sleep(300);
    await press("peopleGraph.details", graph());
    const picked = [centre(), card()];
    document.querySelector('aside nav button').click();
    await sleep(500);
    await press("readerXray.viewGraph");
    return { first, picked, again: [centre(), card()] };
  `);
  assert.deepEqual(seen, { first: "Ann", picked: ["Bob", "Bob"], again: ["Ann", "Ann"] });
});

test("a name that fits two people lets the reader choose, and never says that there are no ties", async (t) => {
  const seen = await run(t, `
    setPicked({ text: "Sam", context: "", location: "" });
    await sleep(800);
    const text = () => document.querySelector("aside").textContent;
    const says = (key) => text().includes(i18n.t(key));
    const claims = () => says("readerXray.noRelations") || says("readerXray.noRelationsWhole");
    const rows = () => [...document.querySelectorAll("aside li")].map((each) => each.textContent);
    const unsure = [says("readerXray.whichPerson"), claims(), rows(), says("readerXray.summary")];
    [...document.querySelectorAll("aside li [role=button], aside li [role=link]")][1].click();
    await sleep(800);
    return { unsure, chosen: [says("readerXray.whichPerson"), claims(), rows().length, text().includes("quote 2"), says("readerXray.summary")] };
  `);
  assert.deepEqual(seen.unsure.slice(0, 2), [true, false]);
  assert.equal(seen.unsure[2].length, 2);
  assert.match(seen.unsure[2][0], /^Sam.* · Ann$/);
  assert.match(seen.unsure[2][1], /^Sam.* · Bob$/);
  assert.equal(seen.unsure[3], false, "nobody is introduced before the choice");
  assert.deepEqual(seen.chosen, [false, false, 1, true, true]);
});

test("the graph is offered until the reader switches it off", async (t) => {
  assert.deepEqual(await run(t, `
    const offered = () => [...document.querySelectorAll("button")].some((button) => button.textContent === i18n.t("readerXray.viewGraph"));
    const first = offered();
    await save({ people_graph: "false" });
    const off = offered();
    await save({ people_graph: "true" });
    return [first, off, offered()];
  `), [true, false, true]);
});

test("the whole book names everybody, and opening somebody's card moves them to the middle", async (t) => {
  const seen = await run(t, `
    await press("readerXray.viewGraph");
    [...graph().querySelectorAll("[role=radio], button")].find((each) => each.textContent.includes(i18n.t("peopleGraph.viewBook"))).click();
    await sleep(500);
    const back = () => [...graph().querySelectorAll("button")].some((each) => each.textContent === i18n.t("peopleGraph.backToCurrent", { name: centre() }));
    const places = () => Object.fromEntries([...graph().querySelectorAll("[data-person]")].map((each) =>
      [each.dataset.person, each.style.transform.match(/-?[\\d.]+/g).slice(0, 2).map(Number)]));
    const before = places();
    graph().querySelector('[data-person="Carl"]').click();
    await sleep(500);
    const chosen = [centre(), JSON.stringify(places()) === JSON.stringify(before), graph().querySelectorAll("svg line[stroke=transparent]").length];
    // The sheet has been moved: it still opens afresh on the next person.
    graph().querySelector('[aria-label="' + i18n.t("peopleGraph.closer") + '"]').click();
    await sleep(500);
    graph().querySelector('[data-person="Ann"]').click();
    graph().querySelector("[data-graph-stage]").click();
    await sleep(300);
    const moved = [back()];
    graph().querySelector('[data-person="Carl"]').click();
    await sleep(300);
    await press("peopleGraph.details", graph());
    moved.push(back());
    const after = places();
    return { all: people(), moved, chosen, then: [centre(), card()], top: [before.Ann[1] < before.Carl[1], after.Carl[1] < after.Ann[1]] };
  `);
  assert.deepEqual(seen, { all: ["Ann", "Bob", "Carl"], moved: [true, false], chosen: ["Ann", true, 1], then: ["Carl", "Carl"], top: [true, true] });
});

test("the whole book switches to one picture of every tie, and back", async (t) => {
  const seen = await run(t, `
    await press("readerXray.viewGraph");
    [...graph().querySelectorAll("button")].find((each) => each.textContent.includes(i18n.t("peopleGraph.viewBook"))).click();
    await sleep(300);
    const look = () => [people().length, graph().querySelectorAll("svg line[stroke=transparent]").length];
    const before = look();
    await press("peopleGraph.bookTies", graph());
    const ties = look();
    const line = () => graph().querySelector("svg line[stroke=transparent]").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const spots = () => [...graph().querySelectorAll("[data-person]")].map((each) => each.style.transform).join();
    const stood = spots();
    line();
    graph().querySelector('[aria-label="' + i18n.t("peopleGraph.closer") + '"]').click();
    await sleep(500);
    // The sentence takes height from the picture, and somebody else comes to the middle.
    const still = [stood === spots()];
    graph().querySelector('[data-person="Carl"]').click();
    await sleep(300);
    graph().querySelector('[aria-label="' + i18n.t("peopleGraph.closeSentence") + '"]').click();
    await sleep(500);
    const camera = () => graph().querySelector("[data-person]").parentElement.style.transform;
    const seen = camera();
    await press("peopleGraph.details", graph());
    still.push(seen === camera(), centre() === "Carl", stood === spots());
    await press("peopleGraph.bookBlocks", graph());
    return { before, ties, still, after: look() };
  `);
  assert.deepEqual(seen, { before: [3, 0], ties: [3, 2], still: [true, true, true, true], after: [3, 0] });
});

test("a person in the middle without a tie leaves the picture of every tie, selected or not", async (t) => {
  const seen = await run(t, `
    const lone = () => known([tie("2", "Bob", "Carl")]);
    const pickAnn = async () => { graph().querySelector('[data-person="Ann"]').click(); await sleep(300); };
    held = [];
    await press("readerXray.viewGraph");
    held[0].resolve(lone());
    await sleep(300);
    [...graph().querySelectorAll("button")].find((each) => each.textContent.includes(i18n.t("peopleGraph.viewBook"))).click();
    await sleep(300);
    const blocks = people();
    await pickAnn();
    await press("peopleGraph.bookTies", graph());
    const switched = people();
    await emit("ai-relations-b", {});
    await sleep(500);
    held[1].resolve(known(both));
    await sleep(300);
    const tied = people();
    await pickAnn();
    await emit("ai-relations-b", {});
    await sleep(500);
    held[2].resolve(lone());
    await sleep(300);
    return { blocks, switched, tied, later: people() };
  `);
  assert.deepEqual(seen, { blocks: ["Ann", "Bob", "Carl"], switched: ["Bob", "Carl"], tied: ["Ann", "Bob", "Carl"], later: ["Bob", "Carl"] });
});

test("two people: a long cast scrolls in a list that opens on whoever is chosen", async (t) => {
  const seen = await run(t, `
    const cast = Array.from({ length: 30 }, (_, index) => "Person " + index);
    held = [];
    await press("readerXray.viewGraph");
    held[0].resolve({ ...known(cast.map((name, index) => tie("p" + index, "Ann", name))), people: ["Ann", ...cast].map(person) });
    await sleep(300);
    [...graph().querySelectorAll("button")].find((each) => each.textContent.includes(i18n.t("peopleGraph.viewPath"))).click();
    await sleep(300);
    const field = () => [...graph().querySelectorAll("button")].find((each) => each.textContent.startsWith(i18n.t("peopleGraph.pathOther"))).click();
    const list = () => document.querySelector("[data-option-menu]");
    field();
    await sleep(300);
    const height = parseFloat(list().style.maxHeight);
    [...list().querySelectorAll("button")].find((each) => each.textContent === "Person 25").click();
    await sleep(500);
    field();
    await sleep(300);
    return { height, chosen: list().querySelector("[data-active]").textContent };
  `);
  assert.deepEqual(seen, { height: 316, chosen: "Person 25" });
});

test("two people: how they are connected, turned around by opening the other one", async (t) => {
  const seen = await run(t, `
    await press("readerXray.viewGraph");
    const tab = (key) => [...graph().querySelectorAll("[role=radio], button")].find((each) => each.textContent.includes(i18n.t(key))).click();
    const chain = () => [...(graph().querySelector("ol")?.querySelectorAll(":scope > li > button:last-child") ?? [])].map((each) => each.textContent);
    tab("peopleGraph.viewPath");
    await sleep(300);
    const before = graph().textContent.includes(i18n.t("peopleGraph.pathHint"));
    [...graph().querySelectorAll("button")].find((each) => each.textContent.includes(i18n.t("peopleGraph.pathOther"))).click();
    await sleep(300);
    [...document.querySelectorAll("button")].filter((each) => each.textContent.trim() === "Carl").pop().click();
    await sleep(500);
    const there = chain();
    [...graph().querySelectorAll("ol button")].pop().click();
    await sleep(500);
    return { before, there, back: chain(), card: card() };
  `);
  assert.deepEqual(seen, { before: true, there: ["Ann", "Bob", "Carl"], back: ["Carl", "Bob", "Ann"], card: "Carl" });
});

test("two people: the other one leaves the question once gone, or once found to be the person in the middle", async (t) => {
  const seen = await run(t, `
    await press("readerXray.viewGraph");
    [...graph().querySelectorAll("[role=radio], button")].find((each) => each.textContent.includes(i18n.t("peopleGraph.viewPath"))).click();
    await sleep(300);
    const pick = async (name) => {
      [...graph().querySelectorAll("button")].find((each) => each.textContent.includes(i18n.t("peopleGraph.pathOther"))).click();
      await sleep(300);
      [...document.querySelectorAll("button")].filter((each) => each.textContent.trim() === name).pop().click();
      await sleep(500);
    };
    const reads = async (people, relations) => {
      held = [];
      await emit("ai-relations-b", {});
      await sleep(500);
      held[0].resolve({ ...known(relations), people });
      await sleep(500);
      return [Boolean(graph().querySelector("ol")), graph().textContent.includes(i18n.t("peopleGraph.pathHint"))];
    };
    await pick("Carl");
    const gone = await reads([person("Ann"), person("Bob")], [both[0]]);
    const back = await reads(["Ann", "Bob", "Carl"].map(person), both);
    await pick("Carl");
    const merged = await reads([{ ...person("Ann"), names: ["Ann", "Carl"] }, person("Bob")], [both[0]]);
    return { gone, back, merged };
  `);
  assert.deepEqual(seen, { gone: [false, true], back: [false, true], merged: [false, true] });
});

test("Escape closes the sentence under the graph first, whoever is selected, and the graph last", async (t) => {
  const seen = await run(t, `
    await press("readerXray.viewGraph");
    const cross = () => graph()?.querySelector('[aria-label="' + i18n.t("peopleGraph.closeSentence") + '"]') ?? null;
    const chosen = () => [...(graph()?.querySelectorAll("button") ?? [])].some((each) => each.textContent === i18n.t("peopleGraph.details"));
    const escape = async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await sleep(600);
      return [graph() !== null, cross() !== null, chosen()];
    };
    const openSentence = async () => {
      graph().querySelector("svg line[stroke=transparent]").dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await sleep(300);
      return cross() !== null;
    };
    const plain = [await openSentence(), await escape(), await escape()];
    await press("readerXray.viewGraph");
    const sentence = await openSentence();
    graph().querySelector('[data-person="Bob"]').click();
    await sleep(300);
    const both = [sentence, [graph() !== null, cross() !== null, chosen()], await escape(), await escape(), await escape()];
    return { plain, both, card: card() };
  `);
  assert.deepEqual(seen, {
    plain: [true, [true, false, false], [false, false, false]],
    both: [true, [true, true, true], [true, false, true], [true, false, false], [false, false, false]],
    card: "Ann",
  });
});

test("a sentence takes no Escape once its graph is on the way out", async (t) => {
  const seen = await run(t, `
    // The layers' own listener swallows the key; what it leaves alone reaches the page.
    let through = 0;
    document.body.addEventListener("keydown", (event) => { if (event.key === "Escape") through += 1; });
    const escape = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await press("readerXray.viewGraph");
    graph().querySelector("svg line[stroke=transparent]").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await sleep(300);
    // The app's stylesheet fades the panel out; without one it is gone at once.
    graph().animate([{ opacity: 1 }, { opacity: 1 }], { duration: 2000 });
    graph().querySelector('[aria-label="' + i18n.t("common.close") + '"]').click();
    await sleep(30);
    const leaving = graph() !== null;
    escape();
    return { leaving, through };
  `);
  assert.deepEqual(seen, { leaving: true, through: 1 });
});

test("the graph leaves with the card, and when unread chapters are kept back again", async (t) => {
  const seen = await run(t, `
    await press("readerXray.viewGraph");
    const open = [Boolean(graph())];
    await save({ ai_spoiler_guard: "true" });
    open.push(Boolean(graph()));
    await press("readerXray.viewGraph");
    open.push(Boolean(graph()));
    setPicked(null);
    await sleep(500);
    open.push(Boolean(graph()));
    return { open, asked };
  `);
  // The whole book is asked for only by somebody who chose it on the card.
  assert.deepEqual(seen, { open: [true, false, true, false], asked: [false, false] });
});

test("the graph stays open on the same person when the card turns to the whole book", async (t) => {
  assert.deepEqual(await run(t, `
    await save({ ai_spoiler_guard: "true" });
    await press("readerXray.viewGraph");
    const before = [asked.at(-1), centre()];
    await press("readerXray.viewWholeBook");
    await press("readerXray.confirmWholeBook");
    return { before, after: [asked.at(-1), centre()], open: graph() !== null };
  `), { before: [false, "Ann"], after: [true, "Ann"], open: true });
});

test("of two overlapping reads the later one counts, and a later failure keeps what is shown", async (t) => {
  const seen = await run(t, `
    held = [];
    await press("readerXray.viewGraph");
    await emit("ai-relations-b", {});
    await sleep(500);
    held[1].resolve(known([...both, tie("3", "Ann", "Carl")]));
    await sleep(300);
    held[0].resolve(known(both));
    await sleep(300);
    const late = people();
    await emit("ai-relations-b", {});
    await sleep(500);
    held[2].reject("busy");
    await sleep(300);
    return { late, failed: people() };
  `);
  assert.deepEqual(seen, { late: ["Ann", "Bob", "Carl"], failed: ["Ann", "Bob", "Carl"] });
});

// After a change of size, WebKit doesn't redraw what moves inside a <g>. Chromium does, so this can only check the shape.
test("no line of the graph around one person is inside a group", async (t) => {
  const seen = await run(t, `
    await press("readerXray.viewGraph");
    return [...graph().querySelectorAll("[data-graph-stage] line")].map((line) => line.parentElement.tagName);
  `);
  assert.deepEqual(seen, ["svg", "svg"]);
});
