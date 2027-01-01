import assert from "node:assert/strict";
import test from "node:test";

import { createLibraryDriveBrowser, parentFolder, sortDriveItems, type DriveItem } from "../src/components/library-drive-browser.ts";
import { driveFileSize, driveProgress } from "../src/components/library-drive.ts";

const HOME = { server_url: "https://dav.example.com/", username: "reader" };
const item = (path: string, is_dir = false): DriveItem => ({
  name: path.slice(path.lastIndexOf("/") + 1), path, is_dir, size: 1, modified: null, book_id: null,
});
const imported = (id: string) => ({ imported: [{ id }], failures: [], on_shelf: [] });
const noQuestion = (): Promise<"allow" | "deny"> => assert.fail("nothing to ask on Wi-Fi");
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A drive whose answers come when the test says so, in any order. */
function drive() {
  const calls: { command: string; args?: Record<string, unknown>; resolve: (value: unknown) => void; reject: (code: string) => void; fail: (error: Error) => void }[] = [];
  const browser = createLibraryDriveBrowser((command, args) => new Promise((resolve, reject) => {
    calls.push({ command, args, resolve, reject: (code) => reject(new Error(`LIBRARY_DRIVE_${code}`)), fail: reject });
  }));
  const answer = async (value: unknown) => { calls.at(-1)!.resolve(value); await settle(); };
  const refuse = async (code: string) => { calls.at(-1)!.reject(code); await settle(); };
  return { browser, calls, answer, refuse, names: () => browser.get().items?.map(({ name }) => name) };
}

test("folders come first, and numbers count the way a person does", () => {
  const sorted = sortDriveItems([item("第10章.txt"), item("第2章.txt"), item("z", true)]);
  assert.deepEqual(sorted.map(({ name }) => name), ["z", "第2章.txt", "第10章.txt"]);
  assert.equal(parentFolder("书/英文"), "书");
  assert.equal(parentFolder("书"), "");
});

test("sizes and progress", () => {
  const MB = 1024 * 1024;
  assert.equal(driveFileSize(0), "");
  assert.equal(driveFileSize(300), "1 KB");
  assert.equal(driveFileSize(1.6 * MB), "1.6 MB");
  assert.equal(driveProgress(16 * MB, 38 * MB), "16 / 38 MB");
  assert.equal(driveProgress(1.5 * MB, 0), "1.5 MB");
});

test("a slow folder left behind never shows in the next one", async () => {
  const { browser, calls, answer, names } = drive();
  browser.open(HOME);
  await answer([item("a", true), item("b", true)]);
  browser.go("a");
  browser.go("b");
  await answer([item("b/2.epub")]);
  calls[1].resolve([item("a/1.epub")]);
  await settle();
  assert.deepEqual(names(), ["2.epub"]);
  browser.go("");
  assert.deepEqual(names(), ["a", "b"], "a folder seen before shows at once");
  await answer([item("a", true)]);
  assert.deepEqual(names(), ["a"], "and is read again");
});

test("opened again it is in the same folder, but another drive starts at its top", async () => {
  const { browser, calls, answer, names } = drive();
  browser.open(HOME);
  await answer([item("a", true)]);
  browser.go("a");
  await answer([item("a/1.epub")]);
  browser.open({ ...HOME });
  assert.equal(calls.at(-1)!.args?.folder, "a");
  assert.deepEqual(names(), ["1.epub"]);
  browser.open({ ...HOME, username: "other" });
  assert.equal(calls.at(-1)!.args?.folder, "");
  assert.equal(browser.get().items, null);
});

test("a search ends with its folder, and with closing the browser", async () => {
  const { browser, answer } = drive();
  browser.open(HOME);
  await answer([item("a", true)]);
  browser.search("moby");
  await answer([item("a", true)]);
  assert.equal(browser.get().query, "moby", "an answer from the drive leaves it");
  browser.go("a");
  assert.equal(browser.get().query, "");
  browser.search("dick");
  browser.open(HOME);
  assert.equal(browser.get().query, "", "opened again it shows the whole folder");
  assert.equal(browser.get().folder, "a");
});

test("a folder that cannot be read says why, and trying again clears it", async () => {
  const { browser, answer, refuse } = drive();
  browser.open(HOME);
  await refuse("OFFLINE");
  assert.equal(browser.get().listErrorKey, "libraryDrive.error.offline");
  void browser.reload();
  assert.equal(browser.get().listErrorKey, null);
  await answer([]);
  assert.deepEqual(browser.get().items, []);
});

test("an added book is marked, and its outcome is handed out once", async () => {
  const { browser, calls, answer } = drive();
  browser.open(HOME);
  await answer([item("1.epub"), item("2.epub")]);
  void browser.add("1.epub", noQuestion);
  void browser.add("2.epub", noQuestion);
  assert.equal(calls.length, 2, "one book at a time");
  browser.progress({ path: "2.epub", received: 9, total: 9 });
  browser.progress({ path: "1.epub", received: 5, total: 9 });
  assert.equal(browser.get().download?.received, 5);
  await answer(imported("book-1"));
  assert.equal(browser.get().download, null);
  assert.equal(browser.get().items?.[0].book_id, "book-1");
  const [outcome] = browser.takeOutcomes();
  assert.equal(outcome.name, "1.epub");
  assert.equal(outcome.errorKey, null);
  assert.deepEqual(browser.takeOutcomes(), []);
});

test("a listing asked for before the book was added does not take its mark away", async () => {
  const { browser, calls, answer } = drive();
  browser.open(HOME);
  await answer([item("1.epub")]);
  void browser.add("1.epub", noQuestion);
  browser.open(HOME);
  const [, download, stale] = calls;
  download.resolve(imported("book-1"));
  await settle();
  stale.resolve([item("1.epub")]);
  await settle();
  assert.equal(browser.get().items?.[0].book_id, "book-1");
  assert.equal(calls.length, 4);
});

test("a book that ends after the drive was changed marks nothing on the new one", async () => {
  const { browser, calls, answer } = drive();
  browser.open(HOME);
  await answer([item("1.epub")]);
  void browser.add("1.epub", noQuestion);
  browser.open({ ...HOME, username: "other" });
  await answer([item("1.epub")]);
  calls[1].resolve(imported("book-1"));
  await settle();
  assert.equal(browser.get().items?.[0].book_id, null);
  assert.equal(browser.takeOutcomes().length, 1);
});

test("cancelling says nothing; a failure stays on its book until the next try", async () => {
  const { browser, calls, answer, refuse } = drive();
  browser.open(HOME);
  await answer([item("1.epub")]);
  void browser.add("1.epub", noQuestion);
  browser.cancel();
  browser.cancel();
  assert.deepEqual(calls.slice(2).map(({ command }) => command), ["library_drive_cancel"]);
  calls[1].reject("CANCELLED");
  await settle();
  assert.equal(browser.get().failed, null);
  assert.deepEqual(browser.takeOutcomes(), []);

  void browser.add("1.epub", noQuestion);
  await refuse("DISK_FULL");
  assert.deepEqual(browser.get().failed, { path: "1.epub", errorKey: "libraryDrive.error.diskFull" });
  assert.equal(browser.takeOutcomes()[0].result, null);
  void browser.add("1.epub", noQuestion);
  assert.equal(browser.get().failed, null);
  await answer({ imported: [], on_shelf: [], failures: [{ file_name: "1.epub", error: "EMPTY_BOOK" }] });
  assert.equal(browser.get().failed?.errorKey, "import.emptyBook");
});

test("on mobile data the reader is asked first: a no adds nothing, a yes starts the book", async () => {
  const { browser, calls, answer } = drive();
  browser.open(HOME);
  await answer([item("1.epub")]);
  let reply!: (consent: "allow" | "deny") => void;
  const ask = () => new Promise<"allow" | "deny">((resolve) => { reply = resolve; });
  const refusal = new Error("BOOK_DOWNLOAD_NEEDS_CELLULAR_CONSENT");

  void browser.add("1.epub", ask);
  calls[1].fail(refusal);
  await settle();
  assert.equal(browser.get().download, null, "nothing runs while the question stands");
  reply("deny");
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(browser.get().failed, null);
  assert.deepEqual(browser.takeOutcomes(), []);

  void browser.add("1.epub", ask);
  calls[2].fail(refusal);
  await settle();
  reply("allow");
  await settle();
  assert.equal(calls.length, 4);
  await answer(imported("book-1"));
  assert.equal(browser.get().items?.[0].book_id, "book-1");
});
