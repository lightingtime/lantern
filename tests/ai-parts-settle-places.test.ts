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

/** Two parts of a card settle one after the other, the second while the first still moves. */
test("a part's text waits for its room when another part settles meanwhile", async (t) => {
  const chrome = findHeadlessChromium();
  const dir = mkdtempSync(join(tmpdir(), "lantern-settle-places-"));
  assertSafeTestDataDir(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  await build({
    bundle: true, outfile: join(dir, "fixture.js"),
    stdin: {
      loader: "ts", resolveDir: process.cwd(),
      contents: `
        import { measurePlaces, settlePlaces } from "./src/components/ai-parts/places";
        const root = document.getElementById("card")!;
        const part = (name: string) => root.querySelector<HTMLElement>('[data-part="' + name + '"]')!;
        const settle = (name: string) => {
          const before = measurePlaces(root);
          (part(name).firstElementChild as HTMLElement).style.height = "200px";
          settlePlaces(root, before);
        };
        const read = () => ({
          textShown: Number(getComputedStyle(part("a").firstElementChild!).opacity),
          covered: part("a").getBoundingClientRect().bottom - part("b").getBoundingClientRect().top,
        });
        const at = (ms: number) => document.getAnimations().forEach((animation) => {
          animation.pause();
          animation.currentTime = ms;
        });
        settle("a");
        at(60);
        const first = read();
        settle("b");
        const second = read();
        at(10000);
        const end = read();
        const before = measurePlaces(root);
        part("a").insertAdjacentHTML("beforebegin", '<section data-part="n"><h3>n</h3><div data-part-body style="height:200px">n</div></section>');
        root.insertAdjacentHTML("beforeend", '<section data-part="z"><div data-part-body>z</div></section>');
        settlePlaces(root, before);
        const shown = () => ["n", "z"].flatMap((name) => [...part(name).children].map((row) => Number(getComputedStyle(row).opacity)));
        at(60);
        const inserted = { covered: part("n").getBoundingClientRect().bottom - part("a").getBoundingClientRect().top, shown: shown() };
        settle("c");
        const insertedNext = shown();
        at(10000);
        document.body.textContent = JSON.stringify({ first, second, end, inserted, insertedNext, insertedEnd: shown() });
      `,
    },
  });
  const page = join(dir, "index.html");
  const part = (name: string) => `<section data-part="${name}"><div data-part-body style="height:20px">${name}</div></section>`;
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><body><div id="card">${part("a")}${part("b")}${part("c")}</div><script src="fixture.js"></script></body>`);
  const args = buildHeadlessChromeArgs(join(dir, "profile"))
    .filter((arg) => !arg.startsWith("--remote-debugging-port") && arg !== "about:blank");
  const output = spawnSync(chrome, [...args, "--window-size=600,900", "--dump-dom", pathToFileURL(page).href], {
    encoding: "utf8",
    timeout: 30000,
  });
  const body = output.stdout.match(/<body[^>]*>(\{.*\})<\/body>/s)?.[1];
  assert.ok(body, output.stderr + output.stdout.slice(-1500));
  const result = JSON.parse(body);
  assert.ok(result.first.covered > 20 && result.first.textShown < 0.1, JSON.stringify(result));
  assert.ok(result.second.covered > 20, "the part below still covers the new room");
  assert.ok(result.second.textShown < 0.1, `text shows under the part below: ${JSON.stringify(result)}`);
  assert.equal(result.end.textShown, 1);
  // A part put in above others: its heading and text wait too. One added last has nothing over it.
  assert.ok(result.inserted.covered > 20, JSON.stringify(result));
  assert.deepEqual(result.inserted.shown, [0, 0, 1]);
  assert.deepEqual(result.insertedNext, [0, 0, 1]);
  assert.deepEqual(result.insertedEnd, [1, 1, 1]);
});
