import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyXrayLoadError,
  didXrayNavigationSucceed,
  isAtOrPastXrayOrigin,
  mayNamePerson,
  openXrayStep,
  pickedName,
  shouldContinueXrayIndexBuildingPoll,
  XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS,
  xrayAbout,
  xrayStepName,
  type XrayStep,
} from "../src/components/xray-card.ts";

test("navigation closes only after an explicit success acknowledgement", () => {
  assert.equal(didXrayNavigationSucceed(true), true);
  assert.equal(didXrayNavigationSucceed(false), false);
  assert.equal(didXrayNavigationSucceed(undefined), false);
});

test("any AI provider/credential failure is classified distinctly from a generic failure, and carries its code through", () => {
  for (const code of [
    "AI_NOT_CONFIGURED",
    "AI_KEYS_DISABLED",
    "AI_ALL_KEYS_INVALID",
    "AI_NO_USABLE_KEYS",
    "AI_KEYS_COOLING_DOWN",
  ]) {
    const presentation = classifyXrayLoadError(code);
    assert.equal(presentation.kind, "ai");
    assert.equal(presentation.aiFailure?.code, code);
  }
});

test("index lifecycle errors from the card's commands each get their own presentation, not the generic one", () => {
  assert.equal(classifyXrayLoadError("XRAY_INDEX_BUILDING").kind, "indexBuilding");
  assert.equal(classifyXrayLoadError("XRAY_INDEX_FAILED").kind, "indexFailed");
  assert.equal(classifyXrayLoadError("XRAY_INDEX_UNSUPPORTED").kind, "indexUnsupported");
});

test("an unrecognized failure falls back to the generic presentation", () => {
  assert.equal(classifyXrayLoadError("XRAY_PROTOCOL_INVALID").kind, "generic");
  assert.equal(classifyXrayLoadError("BOOK_NOT_FOUND").kind, "generic");
});

test("the index-building auto-retry loop keeps polling under the attempt cap", () => {
  assert.equal(shouldContinueXrayIndexBuildingPoll("indexBuilding", 0), true);
  assert.equal(shouldContinueXrayIndexBuildingPoll("indexBuilding", XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS - 1), true);
});

test("the index-building auto-retry loop stops once the attempt cap is reached", () => {
  assert.equal(shouldContinueXrayIndexBuildingPoll("indexBuilding", XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS), false);
  assert.equal(shouldContinueXrayIndexBuildingPoll("indexBuilding", XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS + 5), false);
});

test("the index-building auto-retry loop stops the moment the classification changes, cap or not", () => {
  assert.equal(shouldContinueXrayIndexBuildingPoll("generic", 0), false);
  assert.equal(shouldContinueXrayIndexBuildingPoll("ai", 0), false);
  assert.equal(shouldContinueXrayIndexBuildingPoll(null, 0), false);
});

test("opening a name adds a step in the scope of the card it was opened from", () => {
  const safe: XrayStep[] = [{ entity: "Wickham", wholeBook: false, title: "Mr. Wickham" }];
  assert.deepEqual(openXrayStep(safe, " Mr. Darcy ").at(-1), { entity: "Mr. Darcy", wholeBook: false });
  const whole: XrayStep[] = [{ entity: "Wickham", wholeBook: true, title: "Mr. Wickham" }];
  assert.equal(openXrayStep(whole, "Mr. Darcy").at(-1)?.wholeBook, true);
});

test("the person on screen, or an empty name, opens nothing", () => {
  const trail: XrayStep[] = [{ entity: "Darcy", wholeBook: false, title: "Mr. Darcy" }];
  assert.equal(openXrayStep(trail, "Mr. Darcy"), trail);
  assert.equal(openXrayStep(trail, "  "), trail);
  assert.equal(openXrayStep([], "Mr. Darcy").length, 0);
});

test("a very long name stays within what the request accepts, without splitting a character", () => {
  const trail: XrayStep[] = [{ entity: "Darcy", wholeBook: false }];
  assert.equal(openXrayStep(trail, "\u{20000}".repeat(300)).at(-1)?.entity, "\u{20000}".repeat(256));
});

test("a step is named by its card, and by what was asked for until there is one", () => {
  assert.equal(xrayStepName({ entity: "Darcy", wholeBook: false }), "Darcy");
  assert.equal(xrayStepName({ entity: "Mr. Dashwood (10)", wholeBook: false }), "Mr. Dashwood");
  assert.equal(xrayStepName({ entity: "Darcy", wholeBook: false, title: "Mr. Darcy" }), "Mr. Darcy");
});

test("a sentence picked from the card says who it is about, by which people, and up to where", () => {
  const trail: XrayStep[] = ["A", "B", "C", "D", "Emilia"].map((entity) => ({ entity, wholeBook: false }));
  trail[4] = { ...trail[4], title: "Emilia, Iago's wife" };
  assert.equal(xrayAbout(trail, "Read so far: 34%", "Relationships: Iago"), "B › C › D › Emilia, Iago's wife · Relationships: Iago · Read so far: 34%");
  assert.equal(xrayAbout([], "Whole book"), "Whole book");
  // However long the names, the whole line fits what a quote may carry.
  const long = trail.map((step) => ({ ...step, title: "x".repeat(160) }));
  const line = xrayAbout(long, "Whole book", "y".repeat(320));
  assert.ok(line.length <= 600 && line.endsWith(" · Whole book"), line);
});

test("an order that cannot be told counts as having jumped back", () => {
  assert.equal(isAtOrPastXrayOrigin("a", "b", () => null), false);
  assert.equal(isAtOrPastXrayOrigin("a", "a", () => null), true);
});

test("turning back one page counts, though that page ends where the card's page begins", () => {
  const starts: Record<string, number> = { "page 10": 100, "page 11": 200, "page 12": 300 };
  const startToEnd = (origin: string, page: string) => starts[origin] - (starts[page] + 100);
  assert.equal(isAtOrPastXrayOrigin("page 11", "page 10", startToEnd), false);
  assert.equal(isAtOrPastXrayOrigin("page 11", "page 11", startToEnd), true);
  assert.equal(isAtOrPastXrayOrigin("page 11", "page 12", startToEnd), true);
});

test("a name or a term can have a card, a clause or a sentence cannot", () => {
  for (const name of ["Mara", "Captain Odell", "Mr. Wren", "J. R. Marsh", "the old keeper", "“Mara Ellery,”", "玛拉", "奥德尔船长", "让-皮埃尔·马尔尚",
    "Captain\n  Odell", "亚历山大·谢尔盖耶维奇·普希金", "阿历克赛·费多罗维奇·卡拉马佐夫", "Prof. Marsh", "Capt. Odell", "Messrs. Wren", "Tobias Wren, Jr.", "Ines Marsh, M.D."]) {
    assert.equal(mayNamePerson(name), true, name);
  }
  for (const text of ["", "…", "Captain Odell has never met me", "He laughed. Mara", "said Mara, and went", "船长把海图仔细折好放在桌上", "玛拉笑了，没有说话"]) {
    assert.equal(mayNamePerson(text), false, text);
  }
});

test("a name picked in speech is looked up without its punctuation", () => {
  for (const [picked, name] of [
    ["“Bingley.”", "Bingley"],
    ["Mr.\n Darcy,", "Mr. Darcy"],
    ["Darcy’s", "Darcy’s"],
    ["「孙悟空」", "孙悟空"],
    ["“J. P.”", "J. P."],
    ["Sammy Jr.,", "Sammy Jr."],
    ["Charlotte!—", "Charlotte"],
    ["…", "…"],
  ]) assert.equal(pickedName(picked), name);
});
