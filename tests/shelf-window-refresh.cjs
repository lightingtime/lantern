// Run alongside tests/shelf-window.cjs with the same production harness.
// Refresh, paging and locate after the library changes under a loaded shelf.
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
const toTop = page => scroll(page).evaluate(el => { el.scrollTop = 0; });
const loaded = (page, count) => page.locator(`[data-shelf-count="${count}"]`).waitFor();
const title = (page, i) => page.locator(`[data-shelf-index="${i}"] h3`).innerText();
const attempts = page => page.evaluate(() => window.log.filter(r => r.start === 500 && r.limit === 100).length);
const sort = (page, mode) => page.locator("select")
  .filter({ has: page.locator('option[value="manual"]') }).selectOption(mode);

async function fill(page, count = 600) {
  await loaded(page, 20);
  for (let n = 40; n <= count; n += 20) {
    await toEnd(page);
    await loaded(page, n);
  }
  await toTop(page);
  await settle(page);
}

async function remove(page) {
  await page.locator('[data-shelf-index="1"] button').first().click({ button: "right" });
  await page.getByRole("button", { name: "Delete this book" }).click();
  await page.getByRole("dialog").locator("button").filter({ hasText: "Delete attached notes" }).click();
}

const add = page => page.getByRole("button", { name: "Add a book" }).first().click();

// A second import that lists nothing only refreshes the shelf, here while the
// search for the first one has a page on the way.
async function locateThroughRefreshes(page, count) {
  await fill(page, 200);
  await page.evaluate(() => { window.mixed = "perf-399"; window.pageDelay = 250; });
  await add(page);
  // The import's refresh has read the flags once it asks for the prefix.
  await page.waitForFunction(() => window.log.some(r => !r.start && r.limit === 200));
  await page.evaluate(() => { window.refreshOnly = true; });
  for (let i = 0; i < count; i++) {
    const seen = await page.evaluate(() => window.pages);
    await page.waitForFunction(n => window.pages > n, i ? seen : 0);
    await add(page);
  }
  await page.locator("[data-located] h3", { hasText: "Book number 399" }).waitFor();
}

// Covers that arrive for listed books must not cost the reader their place.
async function coverThenReturn(page) {
  await fill(page, 200);
  await scroll(page).evaluate(el => { el.scrollTop = 3400; });
  await settle(page);
  await page.evaluate(() => {
    for (const { event, handler } of window.listeners) {
      if (event === "cover-thumbs-ready") handler({ payload: [{ id: "perf-70", path: "/app-data/cover-thumbs/new.jpg" }] });
    }
  });
  await settle(page);
  // A started book opens straight into the reader, without the first-open card.
  const index = await scroll(page).evaluate(el => [...el.querySelectorAll("[data-shelf-index]")]
    .find(cell => cell.dataset.shelfIndex % 9 === 5 &&
      cell.getBoundingClientRect().top >= el.getBoundingClientRect().top).dataset.shelfIndex);
  await page.locator(`[data-shelf-index="${index}"] button`).first().click();
  await page.waitForURL(`**/reader/perf-${index}`);
  await scroll(page).waitFor({ state: "detached" });
  await page.goBack();
  await loaded(page, 200);
  await page.waitForTimeout(1000);
  assert.equal(await scroll(page).evaluate(el => el.scrollTop), 3400);
}

async function changed(page, change, at599, at600) {
  await fill(page);
  await page.evaluate(() => { window.failures = 1; });
  await change(page);
  await page.waitForFunction(() => window.failures === 0);
  await settle(page);
  await toEnd(page);
  await loaded(page, 620);
  assert.equal(await title(page, 599), at599);
  assert.equal(await title(page, 600), at600);
}

const modes = {
  delete: page => changed(page, remove, "Book number 600", "Book number 601"),
  import: page => changed(page, add, "Book number 598", "Book number 599"),
  async cachedSort(page) {
    await fill(page);
    await sort(page, "recent");
    await loaded(page, 20);
    await page.evaluate(() => { window.failures = 1; });
    await sort(page, "manual");
    await page.waitForFunction(() => window.failures === 0);
    await settle(page);
    assert.equal(await title(page, 0), "Book number 0");
    await loaded(page, 600);
    await toEnd(page);
    await loaded(page, 620);
    assert.equal(await title(page, 599), "Book number 599");
  },
  async uncachedSort(page) {
    await loaded(page, 20);
    await page.evaluate(() => { window.failFirst = 1; });
    await sort(page, "recent");
    await page.getByRole("button", { name: /retry/i }).click();
    await loaded(page, 20);
    assert.equal(await title(page, 0), "Book number 799");
  },
  async mixedImport(page) {
    await fill(page);
    await page.evaluate(() => { window.delay = 160; window.mixed = true; });
    await add(page);
    await page.locator("[data-located] h3", { hasText: "Book number 649" }).waitFor();
    await loaded(page, 660);
  },
  locateOneRefresh: page => locateThroughRefreshes(page, 1),
  locateTwoRefreshes: page => locateThroughRefreshes(page, 2),
  coverReturn: coverThenReturn,
  coverReturnPhone: coverThenReturn,
  async persistent(page) {
    await fill(page);
    await page.evaluate(() => { window.failures = Infinity; window.delay = 300; });
    await remove(page);
    await page.waitForFunction(() => window.log.some(r => r.start === 500 && r.limit === 100));
    await toEnd(page);
    // The failed refresh, and at most one automatic retry for the visible tail.
    await page.waitForTimeout(1500);
    assert.equal(await attempts(page), 2);
    await page.waitForTimeout(1000);
    assert.equal(await attempts(page), 2);
    await toTop(page);
    await settle(page);
    await toEnd(page);
    await page.waitForTimeout(1000);
    assert.equal(await attempts(page), 3);
    assert.equal(await page.evaluate(() => window.log.some(r => r.start === 600)), false);
    await page.evaluate(() => { window.failures = 0; });
    await toTop(page);
    await settle(page);
    await toEnd(page);
    await loaded(page, 620);
    assert.equal(await title(page, 599), "Book number 600");
  },
};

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
    for (const [mode, run] of Object.entries(modes)) {
      const page = await browser.newPage({ viewport: { width: mode.endsWith("Phone") ? 390 : 1440, height: 900 } });
      page.setDefaultTimeout(5000);
      try {
        await page.addInitScript(shelfInit, { n: 800, coverB64: "", mode: "file" });
        await page.addInitScript(() => {
          localStorage.setItem("library-sort-mode", "manual");
          const overrides = window.__PERF_OVERRIDES__;
          const list = overrides.list_books;
          const all = new Map();
          let next = null;
          do {
            const result = list({ cursor: next });
            for (const book of result.books) all.set(book.id, book);
            next = result.next_cursor;
          } while (next);
          let manual = [...all.keys()];
          for (const [i, book] of [...all.values()].entries()) {
            if (i % 9 === 5) Object.assign(book, { progress: 22, status: "reading" });
          }
          window.log = [];
          window.failures = 0;
          window.failFirst = 0;
          window.delay = 0;
          window.pageDelay = 0;
          window.pages = 0;
          // The harness event bus keeps its listeners in a Set; note them to send events.
          window.listeners = [];
          const keep = Set.prototype.add;
          Set.prototype.add = function (value) {
            if (value?.event && value.handler) window.listeners.push(value);
            return keep.call(this, value);
          };
          overrides.list_books = args => {
            const start = Number(args.cursor || 0);
            window.log.push({ start, limit: args.limit });
            const order = args.sort === "recent" ? [...all.keys()].reverse().filter(id => manual.includes(id)) : manual;
            const end = start + Math.min(args.limit || 20, 500);
            const result = { books: order.slice(start, end).map(id => all.get(id)), total: order.length,
              next_cursor: end < order.length ? String(end) : null };
            if (window.failFirst && !start) {
              window.failFirst--;
              return Promise.reject(new Error("First batch failed"));
            }
            if (start && !args.limit && window.pageDelay) {
              window.pages++;
              return new Promise(resolve => setTimeout(() => resolve(result), window.pageDelay));
            }
            if (start !== 500 || args.limit !== 100) return result;
            const fail = window.failures > 0;
            return new Promise((resolve, reject) => setTimeout(() => {
              if (fail) {
                window.failures--;
                reject(new Error("Second batch failed"));
              } else resolve(result);
            }, window.delay));
          };
          overrides.delete_book = args => { manual = manual.filter(id => id !== args.id); return null; };
          overrides.import_book_from_dialog = () => {
            if (window.refreshOnly) return { imported: [all.get("perf-0")], failures: [], on_shelf: [] };
            const book = { ...all.get("perf-0"), id: "perf-9000", title: "Book number 9000" };
            all.set(book.id, book);
            manual = [book.id, ...manual];
            return { imported: [book], failures: [], on_shelf: window.mixed ? [all.get(window.mixed === true ? "perf-649" : window.mixed)] : [] };
          };
        });
        await page.goto(base);
        await run(page);
        console.log(mode, "passed");
      } catch (error) {
        console.error(mode, error.message);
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
