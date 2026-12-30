import assert from "node:assert/strict";
import test from "node:test";
import { quoted } from "../src/utils/quoted.ts";

test("a quoted passage never shows doubled quote marks", () => {
  assert.equal(quoted("It is a truth"), "“It is a truth”");
  assert.equal(quoted("the “tolerable” one"), "“the “tolerable” one”");
  assert.equal(quoted("‘Yes,’ said he."), "“‘Yes,’ said he.”");
  for (const own of ["“My dear Mr. Bennet,” said she", "she said, “it is.” ", "\"Yes,\" said he.", "「好。」他说", "他说：『好』"]) {
    assert.equal(quoted(own), own);
  }
});
