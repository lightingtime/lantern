import assert from "node:assert/strict";
import { test } from "node:test";
import { askHintKind, askSwitchDisabled, askSwitchKind, chapterInHand, servicesForSearch } from "../src/components/settings/ask-book.ts";

const base = {
  available: false,
  reason: "requires_compatible_provider",
  explicit: false,
  enabledProfileIds: ["a"],
  reusable: null,
};

test("the switch says why it can or cannot be used", () => {
  assert.equal(askSwitchKind({ ...base, available: true, reason: null }), "ready");
  assert.equal(askSwitchKind({ ...base, enabledProfileIds: [] }), "none");
  assert.equal(askSwitchKind(base), "unsupported");
  assert.equal(askSwitchKind({ ...base, reusable: { profileId: "a", keyless: true } }), "local");
  // The right kind of service, but it refused, or its key is resting.
  assert.equal(askSwitchKind({ ...base, reason: "embedding_endpoint_unavailable" }), "failing");
  assert.equal(askSwitchKind({ ...base, reason: "key_store_unreadable" }), "failing");
  assert.equal(askSwitchKind({ ...base, reusable: { profileId: "a", keyless: false } }), "failing");
  // Only the first service in line is used by itself; another is offered under 更多选项.
  assert.equal(askSwitchKind({ ...base, reusable: { profileId: "b", keyless: false } }), "unsupported");
  assert.equal(askSwitchKind({ ...base, explicit: true }), "failing");
  // Its key was removed, or is on another device.
  assert.equal(askSwitchKind({ ...base, reason: "service_key_missing", reusable: { profileId: "a", keyless: false } }), "noKey");
});

test("the page names the service Rust says search uses, not one it passed over", () => {
  const profile = (id: string, priority: number, enabled = true) => ({ id, priority, enabled });
  const list = [profile("works", 2), profile("unset", 0), profile("off", 1, false), profile("next", 3)];
  const ids = (serviceId?: string | null) => servicesForSearch(list, serviceId).map((item) => item.id);
  assert.deepEqual(ids("works"), ["works", "next"]);
  assert.deepEqual(ids("unset"), ["unset", "works", "next"]);
  assert.deepEqual(ids(null), []);
  assert.deepEqual(ids(), ["unset", "works", "next"]);
});

test("a local service that did not answer is asked again on the next try", () => {
  const kind = askSwitchKind({ ...base, reusable: { profileId: "a", keyless: true } });
  assert.equal(askHintKind(kind, true), "failing");
  assert.equal(kind, "local", "the switch still asks a local service first");
  assert.equal(askSwitchDisabled(false, kind), false);
  assert.equal(askHintKind("ready", true), "failing");
  assert.equal(askHintKind("ready", false), "ready");
  assert.equal(askHintKind("none", true), "none");
});

test("a switch that is on can always be turned off", () => {
  for (const kind of ["ready", "local", "failing", "noKey", "unsupported", "none"] as const) {
    assert.equal(askSwitchDisabled(true, kind), false);
    assert.equal(askSwitchDisabled(false, kind), kind === "noKey" || kind === "unsupported" || kind === "none");
  }
});

test("the chapter in hand never runs past the last one", () => {
  assert.equal(chapterInHand({ chaptersDone: 11, chaptersTotal: 30 }), 12);
  assert.equal(chapterInHand({ chaptersDone: 30, chaptersTotal: 30 }), 30);
  assert.equal(chapterInHand({ chaptersDone: 0, chaptersTotal: 0 }), null);
});
