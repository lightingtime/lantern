// Build vite.config.harness.ts into $PERF_ROOT/harness, then run node tests/shelf-window.cjs.
// Uses the perf harness's in-memory shelf and Playwright's ephemeral headless profile.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { launch, serve } = require("../scripts/perf/lib.cjs");
const { shelfInit } = require("../scripts/perf/fixtures.cjs");

async function exercise(page, base) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(shelfInit, { n: 200, coverB64: "", mode: "file" });
  await page.addInitScript(() => {
    localStorage.setItem("library-sort-mode", "manual");
    const overrides = window.__PERF_OVERRIDES__;
    const list = overrides.list_books;
    overrides.list_books = args => {
      const page = list(args);
      for (const book of page.books) {
        if (Number(book.id.slice(5)) % 9 === 5) {
          book.progress = 22;
          book.status = "reading";
        }
      }
      return page;
    };
  });
  await page.goto(base);
  const grid = page.locator("[data-shelf-count]");
  const scroll = page.locator("[data-shelf-scroll]");
  const cell = i => grid.locator(`[data-shelf-index="${i}"]`);
  const button = i => cell(i).locator("button").first();
  const settle = () => page.evaluate(() => new Promise(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))));
  const scrollTo = async y => {
    await scroll.evaluate((el, y) => { el.scrollTop = y; }, y);
    await settle();
  };
  await grid.waitFor();
  for (let i = 0; i < 40 && await grid.getAttribute("data-shelf-count") !== "200"; i++) {
    await scrollTo(100000);
  }
  assert.equal(await grid.getAttribute("data-shelf-count"), "200");
  assert.ok(await grid.getByRole("listitem").count() < 80);
  assert.equal(await cell(0).count(), 0);
  assert.equal(await cell(199).getAttribute("aria-posinset"), "200");
  assert.equal(await cell(199).getAttribute("aria-setsize"), "201"); // desktop import tile
  assert.equal(await cell(200).getAttribute("aria-posinset"), "201");

  // Keep a focused row, but mount its missing neighbour before moving focus.
  await scrollTo(3400);
  await button(69).focus();
  await scrollTo(7500);
  assert.equal(await cell(70).count(), 0);
  await page.keyboard.press("Tab"); // move handle
  await page.keyboard.press("Tab");
  assert.ok(await button(70).evaluate(el => el === document.activeElement));
  await scrollTo(7500);
  assert.equal(await cell(77).count(), 0);
  await page.keyboard.press("ArrowDown");
  assert.ok(await button(77).evaluate(el => el === document.activeElement));

  // A reader round trip must restore the loaded prefix even after revalidation.
  await scrollTo(3400);
  const before = await cell(77).boundingBox();
  await button(77).click();
  await page.waitForURL("**/reader/perf-77");
  await grid.waitFor({ state: "detached" });
  await page.goBack();
  await cell(77).waitFor();
  await page.waitForFunction(() => window.__SHELF__.calls >= 20);
  await settle();
  assert.equal(await scroll.evaluate(el => el.scrollTop), 3400);
  assert.ok(Math.abs((await cell(77).boundingBox()).y - before.y) < 1);

  // Resize through the desktop auto-fill and phone layout boundaries.
  const anchor = await cell(63).boundingBox();
  await page.setViewportSize({ width: 1090, height: 820 });
  await settle();
  assert.ok(Math.abs((await cell(63).boundingBox()).y - anchor.y) < 1);
  await scrollTo(0);
  await cell(0).waitFor();
  assert.equal(await grid.locator(".motion-stagger-in").count(), 0);

  // Drag beyond the original window without a wheel or a scripted scroll.
  const last = Number(await grid.getByRole("listitem").last().getAttribute("data-shelf-index"));
  const start = await button(0).boundingBox();
  await page.mouse.move(start.x + 50, start.y + 50);
  await page.mouse.down();
  await page.mouse.move(start.x + 55, 818, { steps: 12 });
  await page.waitForFunction(() => document.querySelector("[data-shelf-scroll]").scrollTop > 2800);
  assert.equal(await cell(0).count(), 1);
  await page.mouse.move(start.x + 60, 700, { steps: 4 });
  await page.mouse.up();
  await page.waitForFunction(() => window.__HARNESS__.calls.some(c => c.command === "move_book"));
  const move = await page.evaluate(() => window.__HARNESS__.calls.find(c => c.command === "move_book").args);
  assert.equal(move.bookId, "perf-0");
  assert.equal(move.fromRecent, false);
  assert.ok(Number(move.targetId.slice(5)) > last);

  await page.setViewportSize({ width: 390, height: 800 });
  await settle();
  await scrollTo(3400);
  const first = await grid.evaluate(el => [...el.querySelectorAll("[data-shelf-index]")]
    .find(x => x.getBoundingClientRect().bottom > 0).dataset.shelfIndex);
  await scroll.evaluate((el, dy) => { el.scrollTop += dy + 30; }, (await cell(first).boundingBox()).y);
  await settle();
  const y = (await cell(first).boundingBox()).y;
  await page.locator('button[title="3 col"]').evaluate(el => el.click());
  await settle();
  assert.ok(Math.abs((await cell(first).boundingBox()).y - y) < 1);
  const touch = grid.locator("[data-shelf-index]").filter({ visible: true });
  const index = await touch.evaluateAll(cells => cells.find(x => x.getBoundingClientRect().top > 50).dataset.shelfIndex);
  await button(index).dispatchEvent("pointerdown", {
    pointerType: "touch", pointerId: 5, isPrimary: true, button: 0, clientX: 140, clientY: 320,
  });
  await page.getByText("About this book", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
}

// The current app has no bulk-selection control. Exercise the same window
// with two controlled selections to check that recycling cannot own them.
async function selections(page) {
  const { outputFiles } = await require("esbuild").build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { DndContext } from "@dnd-kit/core";
      import ShelfWindow from "./src/components/ShelfWindow";
      const books = Array.from({ length: 200 }, (_, id) => ({ id: String(id) }));
      function Test() {
        const [selected, setSelected] = useState([]);
        return <DndContext><div data-shelf-scroll style={{ height: 300, overflow: "auto" }}>
          <ShelfWindow books={books} total={200} className="shelf">
            {book => <button style={{ height: 100 }} aria-pressed={selected.includes(book.id)}
              onClick={() => setSelected([...selected, book.id])}>{book.id}</button>}
          </ShelfWindow>
        </div></DndContext>;
      }
      createRoot(document.body).render(<Test />);
    ` },
    bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  });
  await page.setContent("<style>.shelf{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.col-span-full{grid-column:1/-1}</style>");
  await page.addScriptTag({ content: outputFiles[0].text });
  for (const i of [0, 1]) await page.locator(`[data-shelf-index="${i}"] button`).click();
  await page.evaluate(() => { document.activeElement.blur(); });
  const scroll = page.locator("[data-shelf-scroll]");
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.locator('[data-shelf-index="0"]').waitFor({ state: "detached" });
  await scroll.evaluate(el => { el.scrollTop = 0; });
  await page.locator('[data-shelf-index="0"]').waitFor();
  assert.equal(await page.locator('[aria-pressed="true"]').count(), 2);
}

async function main() {
  const root = fs.realpathSync(process.env.PERF_ROOT);
  const temp = fs.realpathSync(os.tmpdir());
  assert.ok(root === temp || root.startsWith(temp + path.sep), "Use a temporary PERF_ROOT");
  const cover = fs.readFileSync("scripts/perf/assets/cover-thumb.jpg");
  const { server, base } = await serve(path.join(root, "harness"), null, (req, res) => {
    if (!req.url.startsWith("/__harness/file")) return false;
    res.setHeader("Content-Type", "image/jpeg");
    res.end(cover);
    return true;
  });
  let browser;
  try {
    browser = await launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(6000);
    await exercise(page, base);
    await selections(await browser.newPage());
    console.log("Shelf window interactions passed");
  } finally {
    await browser?.close();
    server.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
