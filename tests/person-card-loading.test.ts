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

/** Runs `script` against the hook that fills the card, with every answer given by hand. */
async function run(t: { after: (fn: () => void) => void }, script: string) {
  const dir = mkdtempSync(join(tmpdir(), "lantern-person-card-"));
  assertSafeTestDataDir(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  await build({
    bundle: true, jsx: "automatic", outfile: join(dir, "fixture.js"),
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
    stdin: {
      loader: "tsx", resolveDir: process.cwd(),
      contents: `
        import { createRoot } from "react-dom/client";
        import { mockIPC } from "@tauri-apps/api/mocks";
        import { emit } from "@tauri-apps/api/event";
        import { usePersonCard } from "./src/components/person-card/usePersonCard";

        const intros = [], collects = [], cancelled = [];
        let unread = false, couldBe = [], intro = null, collecting = true, slow = 0;
        const byHand = (list, args) => new Promise((resolve, reject) => list.push({ entity: args.entity, wholeBook: args.wholeBook, resolve, reject }));
        mockIPC((command, args) => {
          if (command === "person_card") {
            const card = { title: args.entity, scope: args.wholeBook ? "wholeBook" : "safe", intro, nothingRead: false, sources: [] };
            return slow ? new Promise((resolve) => setTimeout(() => resolve(card), slow)) : card;
          }
          if (command === "book_people_relations") return { people: [], relations: [], picked: null, couldBe, scope: args.wholeBook ? "wholeBook" : "safe", unread, collecting };
          if (command === "ai_person_intro") return byHand(intros, args);
          if (command === "collect_person_relations") return byHand(collects, args);
          if (command === "ai_cancel") cancelled.push(args.requestId);
          return null;
        }, { shouldMockEvents: true });

        const readPosition = async () => ({ currentLocation: null, visibleContext: null });
        let now;
        function Card(props) {
          now = usePersonCard({ bookId: "b", readPosition, ...props });
          return null;
        }
        const root = createRoot(document.getElementById("app"));
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        let visit = 0;
        const open = async (entity, wholeBook = false) => {
          root.render(<Card visit={++visit} entity={entity} wholeBook={wholeBook} />);
          // Longer than the pause before somebody stepped past is asked about.
          await sleep(400);
        };
        const say = (text) => ({ kind: "person", text });
        (async () => {
          const result = await (async () => { ${script} })().catch((error) => String(error));
          document.body.textContent = JSON.stringify(result);
        })();
      `,
    },
  });
  const page = join(dir, "index.html");
  writeFileSync(page, '<!doctype html><meta charset="utf-8"><body><div id="app"></div><script src="fixture.js"></script></body>');
  const args = buildHeadlessChromeArgs(join(dir, "profile"))
    .filter((arg) => !arg.startsWith("--remote-debugging-port") && arg !== "about:blank");
  const output = spawnSync(
    findHeadlessChromium(),
    [...args, "--virtual-time-budget=8000", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(output.status, 0, output.stderr);
  const body = output.stdout.match(/<body[^>]*>([[{].*[\]}])<\/body>/s)?.[1];
  assert.ok(body, output.stderr + output.stdout.slice(-1500));
  return JSON.parse(body);
}

test("an answer or a retry that comes after a step is not painted on the next card", async (t) => {
  const seen = await run(t, `
    await open("Wickham", true);
    const { retryIntro, retryCollect } = now;
    await open("Wickham");
    intros[1].resolve(say("read so far"));
    await sleep(50);
    intros[0].resolve(say("whole book"));
    retryIntro();
    retryCollect();
    await sleep(50);
    return { intro: now.intro.text, scope: now.known.scope, asked: intros.length };
  `);
  assert.deepEqual(seen, { intro: "read so far", scope: "safe", asked: 2 });
});

test("stepping back to somebody keeps the request already made about them", async (t) => {
  const seen = await run(t, `
    for (const name of ["A", "B", "A"]) await open(name);
    const back = cancelled.length;
    for (const name of ["C", "D"]) await open(name);
    return { back, later: cancelled.length };
  `);
  assert.equal(seen.back, 0);
  assert.ok(seen.later > 0, "people left behind are given up in the end");
});

test("a failure is news only while chapters already read are missing", async (t) => {
  const seen = await run(t, `
    const errors = [];
    for (unread of [false, true]) {
      await open("A" + unread);
      collects.at(-1).reject("offline");
      await sleep(50);
      errors.push(now.collectError);
    }
    return errors;
  `);
  assert.deepEqual(seen, [null, "offline"]);
});

const SEVERAL = `const several = ["Mr. Bennet", "Mrs. Bennet"];
  const saved = async () => { await emit("ai-relations-b"); await sleep(400); };
`;

test("a name that fits several people is not introduced until it is clear whose it is", async (t) => {
  const seen = await run(t, SEVERAL + `
    couldBe = several;
    await open("Bennet");
    const unsure = intros.length;
    couldBe = [];
    collects.at(-1).resolve(null);
    await sleep(50);
    intros.at(-1)?.resolve(say("the mother"));
    await sleep(50);
    return { unsure, asked: intros.length, intro: now.intro?.text };
  `);
  assert.deepEqual(seen, { unsure: 0, asked: 1, intro: "the mother" });
});

test("an introduction from before the name was in doubt never comes back", async (t) => {
  const seen = await run(t, SEVERAL + `
    const out = [];
    // Answered before the doubt, during it, and after it.
    for (const when of [0, 1, 2]) {
      couldBe = [];
      await open("Bennet" + when);
      const first = intros.at(-1);
      if (when === 0) { first.resolve(say("the father")); await sleep(50); }
      couldBe = several;
      await saved();
      if (when === 1) { first.resolve(say("the father")); await sleep(50); }
      const inDoubt = now.intro;
      couldBe = [];
      await saved();
      if (when === 2) { first.resolve(say("the father")); await sleep(50); }
      const before = now.intro;
      const again = intros.at(-1) !== first;
      intros.at(-1).resolve(say("the mother"));
      await sleep(50);
      out.push([inDoubt, before, again, now.intro.text]);
    }
    // Kept on file from then.
    couldBe = several;
    intro = say("the father");
    await open("Bennet");
    const kept = now.intro;
    couldBe = [];
    await saved();
    return { out, kept, sure: now.intro, asked: intros.length };
  `);
  assert.deepEqual(seen, { out: [0, 1, 2].map(() => [null, null, true, "the mother"]), kept: null, sure: null, asked: 7 });
});

test("a name that becomes clear in the pause after a quick step is introduced", async (t) => {
  const seen = await run(t, `
    collecting = false;
    root.render(<Card visit={++visit} entity="Jane" wholeBook={false} />);
    await sleep(10);
    couldBe = ["Mr. Bennet", "Mrs. Bennet"];
    slow = 250;
    root.render(<Card visit={++visit} entity="Bennet" wholeBook={false} />);
    await sleep(20);
    emit("ai-relations-b");
    // The card is filled at 250 ms, reads again at 320, and the pause ends at 500.
    await sleep(260);
    couldBe = [];
    slow = 0;
    await sleep(120);
    const inPause = [now.known.couldBe.length, intros.some(({ entity }) => entity === "Bennet")];
    await sleep(400);
    return [...inPause, intros.at(-1).entity];
  `);
  assert.deepEqual(seen, [0, false, "Bennet"]);
});
