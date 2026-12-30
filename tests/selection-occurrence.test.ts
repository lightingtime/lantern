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

// Pride and Prejudice, chapter 3: the second "countenance" stands past the
// first 800 characters.
const LONG = `Mr. Bingley was good looking and gentleman-like; he had a pleasant countenance, and easy, unaffected
  manners. ${"His sisters were fine women, with an air of decided fashion. ".repeat(14)}Not all his large estate in
  Derbyshire could save him from having a most forbidding, <em>disagreeable</em> countenance, and being unworthy to be
  compared with his friend.`;
const LONG_TEXT = LONG.replace(/<[^>]+>/g, "");
const PADDED = `${"a ".repeat(50)}bank ${"b ".repeat(297)}bank ${"c ".repeat(45)}c`;

test("a repeated word is looked up where the reader selected it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lantern-occurrence-"));
  assertSafeTestDataDir(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  await build({
    bundle: true, outfile: join(dir, "fixture.js"),
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}", __APP_VERSION__: '"0.0.0"' },
    loader: { ".png": "dataurl", ".svg": "dataurl" },
    stdin: {
      loader: "ts", resolveDir: process.cwd(),
      contents: `
        import { contextForRange, sentenceContextForRange } from "./src/components/reader-interaction";
        const read = (id, word, nth) => {
          const walker = document.createTreeWalker(document.getElementById(id), NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(), left = nth; node; node = walker.nextNode()) {
            for (let at = node.data.indexOf(word); at >= 0; at = node.data.indexOf(word, at + 1)) {
              if (left-- > 0) continue;
              const range = document.createRange();
              range.setStart(node, at);
              range.setEnd(node, at + word.length);
              return { context: contextForRange(range, word), occurrence: sentenceContextForRange(range, word, "en")?.occurrence };
            }
          }
        };
        const out = {
          longFirst: read("long", "countenance", 0), longSecond: read("long", "countenance", 1),
          sameFirst: read("same", "bank", 0), sameSecond: read("same", "bank", 1),
          longOnce: read("long", "unworthy", 0), nearStart: read("long", "gentleman", 0),
          padded: read("padded", "bank", 1),
          once: read("same", "river", 0),
          swapped: read("swapped", "雨", 1),
        };
        document.getElementById("out").textContent = JSON.stringify(out);
      `,
    },
  });
  writeFileSync(join(dir, "index.html"), `<!doctype html><meta charset="utf-8">
    <p id="long">\n  ${LONG}</p>
    <p id="padded">${" ".repeat(10)}${PADDED}${" ".repeat(10)}</p>
    <p id="same">The bank stood on the river bank; a banker owned it.</p>
    <p id="swapped"><span data-weave="{}"><span data-weave-en data-cfi-ignore>Yesterday</span><span data-weave-hidden>昨天</span></span>下雨，今天又下雨。</p>
    <pre id="out"></pre><script src="fixture.js"></script>`);
  const args = buildHeadlessChromeArgs(join(dir, "chrome"), ["--dump-dom", "--virtual-time-budget=2000"])
    .filter((arg) => !arg.startsWith("--remote-debugging"));
  args[args.length - 1] = pathToFileURL(join(dir, "index.html")).href;
  const { stdout } = spawnSync(findHeadlessChromium(), args, { encoding: "utf8", timeout: 60_000 });
  const out = JSON.parse(/<pre id="out">(.*?)<\/pre>/s.exec(stdout)![1].replaceAll("&amp;", "&"));

  assert.match(out.longFirst.context, /^Mr\. Bingley was good looking/);
  // Told apart although each passage has the word once: cards saved before
  // the passage followed the selection may explain the other place.
  assert.match(out.longFirst.occurrence, /pleasant ⟦countenance⟧, and easy/);
  assert.match(out.longSecond.occurrence, /disagreeable ⟦countenance⟧, and being/);
  assert.match(out.longSecond.context, /disagreeable countenance, and being unworthy/);
  assert.doesNotMatch(out.longSecond.context, /pleasant countenance/);
  assert.ok(out.longSecond.context.length <= 800);

  // A word that stands there once: what was sent before, to the letter.
  assert.equal(out.longOnce.context, LONG_TEXT.slice(LONG_TEXT.indexOf("unworthy") - 300).slice(0, 800));
  assert.equal(out.nearStart.context, LONG_TEXT.slice(0, 800));
  assert.equal(out.longOnce.occurrence, undefined);
  // Over 800 characters only with the white space around it.
  assert.equal(out.padded.context.length, 795);
  assert.match(out.padded.occurrence, /⟦bank⟧/);

  assert.equal(out.sameFirst.occurrence, "The ⟦bank⟧ stood on the river bank; a banker owned it.");
  assert.equal(out.sameSecond.occurrence, "The bank stood on the river ⟦bank⟧; a banker owned it.");
  assert.equal(out.once.occurrence, undefined);
  assert.equal(out.swapped.occurrence, "Yesterday下雨，今天又下⟦雨⟧。", "a swap's hidden Chinese is not counted");
});
