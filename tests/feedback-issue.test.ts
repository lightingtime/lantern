import test from "node:test";
import assert from "node:assert/strict";
import { feedbackIssue } from "../src/components/settings/feedback-issue.ts";

const base = { kindLabel: "问题", device: "Lantern 4.4.1\nmacOS 26.1 · aarch64", pasteHere: "PASTE", shortLinks: false };
const read = (url: string) => new URL(url).searchParams;

test("the page is filled with the reader's words and what the form shows", () => {
  const { url, copy } = feedbackIssue({ ...base, message: "  点单词没反应 & 100%\n第二行 #1 " });
  assert.equal(copy, null);
  assert.match(url, /^https:\/\/github\.com\/OA-Creation\/lantern\/issues\/new\?/);
  assert.equal(read(url).get("title"), "[问题] 点单词没反应 & 100%");
  assert.equal(read(url).get("body"), "点单词没反应 & 100%\n第二行 #1\n\n---\n\nLantern 4.4.1\nmacOS 26.1 · aarch64");
});

test("a cleared version line leaves nothing behind", () => {
  assert.equal(read(feedbackIssue({ ...base, device: " ", message: "hi" }).url).get("body"), "hi");
});

test("text too long for a link is copied whole, and the link stays short enough to survive sign-in", () => {
  const message = "字😀".repeat(3_000);
  const { url, copy } = feedbackIssue({ ...base, message });
  assert.equal(copy, `${message}\n\n---\n\n${base.device}`);
  assert.equal(read(url).get("body"), "PASTE");
  assert.ok(encodeURIComponent(url).length < 8_000);
  assert.doesNotMatch(read(url).get("title")!, /\uFFFD/);
});

test("just under the limit, the address encoded again for sign-in still fits", () => {
  for (let n = 1; n < 700; n += 1) {
    const { url, copy } = feedbackIssue({ ...base, message: "字".repeat(n) });
    if (copy === null) assert.ok(encodeURIComponent(url).length <= 8_000, `${n}`);
  }
});

test("Windows gets a link its shell can open, whatever was written", () => {
  for (const n of [50, 150, 250, 3_000]) {
    const { url } = feedbackIssue({ ...base, message: "字".repeat(n), pasteHere: "（内容较长，已经复制好了，请粘贴到这里）", shortLinks: true });
    assert.ok(url.length <= 2_000, `${n}: ${url.length}`);
  }
});
