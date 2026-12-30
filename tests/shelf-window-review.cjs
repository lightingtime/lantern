// Run alongside tests/shelf-window.cjs with the same production harness.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { launch, serve } = require("../scripts/perf/lib.cjs");
const { shelfInit } = require("../scripts/perf/fixtures.cjs");

const settle = page => page.evaluate(() => new Promise(done =>
  requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))));
const scroll = page => page.locator("[data-shelf-scroll]");
const toEnd = page => scroll(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
const loaded = (page, count) => page.locator(`[data-shelf-count="${count}"]`).waitFor();

async function fill(page, count) {
  await loaded(page, 20);
  for (let n = 40; n <= count; n += 20) {
    await toEnd(page);
    await loaded(page, n);
  }
}

async function refresh(page, mode) {
  await fill(page, 600);
  await scroll(page).evaluate(el => { el.scrollTop = 3400; });
  await page.locator('[data-shelf-index="77"] button').first().click();
  await page.waitForURL("**/reader/perf-77");
  await scroll(page).waitFor({ state: "detached" });
  await page.goBack();
  await page.waitForFunction(() => window.finishBatch);
  await loaded(page, 600);
  await toEnd(page);
  await settle(page);
  assert.equal(await page.evaluate(() => window.offsets.includes(600)), false);
  if (mode === "switch") {
    await page.locator("select").filter({ has: page.locator('option[value="manual"]') }).selectOption("recent");
    await loaded(page, 20);
    await page.evaluate(() => window.finishBatch());
    await settle(page);
    await loaded(page, 20);
    assert.equal(await page.evaluate(() => window.offsets.includes(600)), false);
    return;
  }
  if (mode === "failure") {
    // The failed refresh leaves the prefix stale: the visible tail refetches it
    // once, and only then pages on.
    await page.evaluate(() => {
      window.failedBatch = window.finishBatch;
      window.finishBatch(true);
    });
    await page.waitForFunction(() => window.finishBatch !== window.failedBatch);
    assert.equal(await page.evaluate(() => window.offsets.includes(600)), false);
  }
  await page.evaluate(() => window.finishBatch());
  await loaded(page, 620);
  assert.equal(await page.evaluate(() => window.offsets.filter(n => n === 600).length), 1);
  const title = await page.locator('[data-shelf-index="599"] h3').innerText();
  assert.equal(title, "Refreshed 599");
  await toEnd(page);
  await loaded(page, 640);
}

async function tab(page) {
  await fill(page, 200);
  const grid = page.locator("[data-shelf-count]");
  await grid.evaluate(el => {
    for (const side of ["before", "after"]) {
      const button = document.createElement("button");
      button.id = side;
      el[side](button);
    }
    document.querySelector("#before").focus({ preventScroll: true });
  });
  await toEnd(page);
  await settle(page);
  assert.equal(await grid.locator('[data-shelf-index="0"]').count(), 0);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.querySelector("[data-book-cover]")?.dataset.bookCover), "perf-0");
  await settle(page);
  assert.ok(await page.evaluate(() => document.activeElement.getBoundingClientRect().top >= 0));
  await page.evaluate(() => document.querySelector("#after").focus({ preventScroll: true }));
  await scroll(page).evaluate(el => { el.scrollTop = 0; });
  await settle(page);
  await page.keyboard.press("Shift+Tab");
  assert.ok(await grid.locator('[data-shelf-index="200"] button').last().evaluate(el => el === document.activeElement));
}

async function bottom(page) {
  await loaded(page, 20);
  await toEnd(page);
  await loaded(page, 40);
  await settle(page);
  assert.ok(await scroll(page).evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop > 200));
  for (let n = 60; n <= 200; n += 20) {
    await toEnd(page);
    await loaded(page, n);
  }
  await toEnd(page);
  await settle(page);
  await settle(page);
  assert.equal(await scroll(page).evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop), 0);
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
    for (const mode of ["bottom", "tab", "slow", "failure", "switch"]) {
      const page = await browser.newPage({ viewport: { width: mode === "bottom" ? 390 : 1440, height: 900 } });
      page.setDefaultTimeout(5000);
      try {
        await page.addInitScript(shelfInit, { n: ["bottom", "tab"].includes(mode) ? 200 : 800, coverB64: "", mode: "file" });
        await page.addInitScript(() => {
          localStorage.setItem("library-sort-mode", "manual");
          const overrides = window.__PERF_OVERRIDES__;
          const list = overrides.list_books;
          window.offsets = [];
          overrides.list_books = args => {
            const start = Number(args.cursor);
            const size = Math.min(args.limit || 20, 500);
            window.offsets.push(start);
            const result = list(args);
            while (result.books.length < size && result.next_cursor) {
              const next = list({ cursor: result.next_cursor });
              result.books.push(...next.books);
              result.next_cursor = next.next_cursor;
            }
            for (const book of result.books) {
              if (Number(book.id.slice(5)) % 9 === 5) {
                book.progress = 22;
                book.status = "reading";
              }
            }
            if (start !== 500 || args.limit !== 100) return result;
            result.books.at(-1).title = "Refreshed 599";
            return new Promise((resolve, reject) => {
              window.finishBatch = fail => fail ? reject(new Error("Second batch failed")) : resolve(result);
            });
          };
        });
        await page.goto(base);
        if (mode === "bottom") await bottom(page);
        else if (mode === "tab") await tab(page);
        else await refresh(page, mode);
        console.log(mode, "passed");
      } catch (error) {
        console.error(mode, error);
        process.exitCode = 1;
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser?.close();
    server.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
