import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildLiveRequestBody,
  classifyScenarioResult,
  computeExitCode,
  evaluateDryRunScenarios,
  evaluateResponseChecks,
  formatTextReport,
  formatGate,
  liveGate,
  summarizeResults,
  useRustPrompts,
} from "../scripts/ai-eval/run-eval.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SCENARIOS_PATH = path.join(REPO_ROOT, "scripts", "ai-eval", "scenarios.json");
const RUN_EVAL_PATH = path.join(REPO_ROOT, "scripts", "ai-eval", "run-eval.mjs");
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, "package.json");

function loadRustPrompts(): Record<string, unknown> {
  const promptsPath = process.env.LANTERN_EVAL_PROMPTS;
  assert.ok(
    promptsPath && fs.existsSync(promptsPath),
    "LANTERN_EVAL_PROMPTS must point to real Rust-assembled prompts JSON (run via `npm run test:ai-eval`)",
  );
  return JSON.parse(fs.readFileSync(promptsPath, "utf8"));
}

test("buildLiveRequestBody omits temperature for Claude-compatible models", () => {
  const messages = [
    { role: "system", content: "You are a reading assistant." },
    { role: "user", content: "Explain this sentence." },
  ];
  const body = buildLiveRequestBody("claude-sonnet-4-5", messages);
  assert.deepEqual(body, { model: "claude-sonnet-4-5", messages });
  assert.equal("temperature" in body, false);

  const source = fs.readFileSync(RUN_EVAL_PATH, "utf8");
  assert.equal(/\btemperature\s*:/.test(source), false);
});

test("classifyScenarioResult and computeExitCode handle all expectedDefect combinations", () => {
  assert.equal(
    classifyScenarioResult({ expectedDefect: false, promptPass: true, responsePass: null }),
    "pass",
  );
  assert.equal(
    classifyScenarioResult({ expectedDefect: false, promptPass: false, responsePass: null }),
    "fail",
  );
  assert.equal(
    classifyScenarioResult({ expectedDefect: true, promptPass: false, responsePass: null }),
    "expected_defect",
  );
  assert.equal(
    classifyScenarioResult({ expectedDefect: true, promptPass: true, responsePass: null }),
    "stale_expected_defect",
  );
  assert.equal(
    classifyScenarioResult({ expectedDefect: true, promptPass: true, responsePass: false }),
    "expected_defect",
  );
  assert.equal(
    classifyScenarioResult({ expectedDefect: true, promptPass: true, responsePass: true }),
    "stale_expected_defect",
  );

  const onlyExpectedDefect = summarizeResults([
    { promptPass: true, expectedDefect: false, status: "pass" },
    { promptPass: false, expectedDefect: true, status: "expected_defect" },
  ]);
  assert.equal(onlyExpectedDefect.passed, 1);
  assert.equal(onlyExpectedDefect.failed, 0);
  assert.equal(onlyExpectedDefect.expectedDefects, 1);
  assert.equal(onlyExpectedDefect.staleExpectedDefects, 0);
  assert.equal(computeExitCode(onlyExpectedDefect, true), 0);

  const unexpectedFailure = summarizeResults([
    { promptPass: false, expectedDefect: false, status: "fail" },
  ]);
  assert.equal(unexpectedFailure.failed, 1);
  assert.equal(computeExitCode(unexpectedFailure, false), 0);
  assert.equal(computeExitCode(unexpectedFailure, true), 1);

  const staleDefect = summarizeResults([
    { promptPass: true, expectedDefect: true, status: "stale_expected_defect" },
  ]);
  assert.equal(staleDefect.staleExpectedDefects, 1);
  assert.equal(computeExitCode(staleDefect, false), 0);
  assert.equal(computeExitCode(staleDefect, true), 1);
});

test("formatTextReport prints 已知缺陷 for expected defects and deletion prompt when fixed", () => {
  const results = [
    {
      id: "S04-known",
      entry: "context_menu_quote_to_chat",
      route: "selected_context",
      spoilerGuardActive: true,
      estTokens: 100,
      promptPass: false,
      promptFailures: ["missing context"],
      knownDefect: "Reader.tsx:4098",
      expectedDefect: true,
      defectRef: "Reader.tsx:4098 / chat.rs:369",
      status: "expected_defect",
      responseFailures: null,
      promptPreview: { systemHead: "sys", userHead: "usr" },
    },
    {
      id: "S01-stale",
      entry: "learning_card",
      route: "learning_card:word",
      spoilerGuardActive: false,
      estTokens: 90,
      promptPass: true,
      promptFailures: [],
      knownDefect: null,
      expectedDefect: true,
      defectRef: "#99",
      status: "stale_expected_defect",
      responseFailures: null,
      promptPreview: { systemHead: "sys", userHead: "usr" },
    },
  ];
  const summary = summarizeResults(results);
  const text = formatTextReport({ live: false, results, summary, fullPrompt: false });

  assert.match(text, /FAIL:\s*0/);
  assert.match(text, /已知缺陷/);
  assert.doesNotMatch(text, /\[FAIL\] S04-known/);
  assert.match(text, /已修好，请删掉 expectedDefect 标记/);
});

test("dry-run suite exits 0 under --fail-on-defect and matches expectedDefect markers", () => {
  const suite = JSON.parse(fs.readFileSync(SCENARIOS_PATH, "utf8"));
  useRustPrompts(loadRustPrompts());
  const { results, summary } = evaluateDryRunScenarios(REPO_ROOT, suite);

  const marked = suite.scenarios.filter((s: { expectedDefect?: boolean }) => s.expectedDefect === true);
  assert.equal(summary.passed + summary.expectedDefects, suite.scenarios.length);
  assert.equal(summary.failed, 0);
  assert.equal(summary.staleExpectedDefects, 0);
  assert.equal(summary.expectedDefects, marked.length);
  assert.equal(computeExitCode(summary, true), 0);

  for (const s of marked) {
    assert.equal(typeof s.defectRef, "string");
    assert.ok(s.defectRef.trim().length > 0, `${s.id} should carry a non-empty defectRef`);
  }

  const text = formatTextReport({ live: false, results, summary, fullPrompt: false });
  assert.doesNotMatch(text, /\[FAIL\]/);
  if (marked.length > 0) {
    assert.match(text, /已知缺陷/);
  }
});

test("marking a passing scenario as expectedDefect exits 1 under --fail-on-defect", () => {
  const suite = JSON.parse(fs.readFileSync(SCENARIOS_PATH, "utf8"));
  useRustPrompts(loadRustPrompts());
  const mutatedSuite = {
    ...suite,
    scenarios: suite.scenarios.map((s: Record<string, unknown>) =>
      s.id === "S01-word-meaning-in-sentence-card"
        ? { ...s, expectedDefect: true, defectRef: "#test-stale" }
        : s,
    ),
  };

  const { results, summary } = evaluateDryRunScenarios(REPO_ROOT, mutatedSuite);
  assert.equal(summary.staleExpectedDefects, 1);
  assert.equal(computeExitCode(summary, true), 1);

  const text = formatTextReport({ live: false, results, summary, fullPrompt: false });
  assert.match(text, /S01-word-meaning-in-sentence-card/);
  assert.match(text, /已修好，请删掉 expectedDefect 标记/);
});

test("package.json exposes eval:ai script", () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
  assert.equal(
    pkg.scripts?.["eval:ai"],
    "node scripts/ai-eval/run-eval.mjs --rust --dry-run --fail-on-defect",
  );
  assert.equal(
    pkg.scripts?.["test:ai-eval"],
    "node scripts/ai-eval/run-eval.mjs --rust --test",
  );
});

test("liveGate holds the batch bar: no missing-context excuse, no spoiler leak, keyword hits at 90%", () => {
  const ok = (id: string) => ({ id, expectedDefect: false, keywordChecked: true, responseFailures: [] as string[] });
  const passing = Array.from({ length: 10 }, (_, i) => ok(`S${i}`));
  assert.equal(liveGate(passing).pass, true);

  const oneMiss = [...passing.slice(0, 9), { ...ok("S9"), responseFailures: ["response mentioned none of: a, b"] }];
  const gate = liveGate(oneMiss);
  assert.equal(gate.keywordHitRate, 0.9);
  assert.equal(gate.pass, true, "exactly 90% is on the floor");

  const twoMiss = [...oneMiss.slice(0, 8), { ...ok("S8"), responseFailures: ["response missing required keyword: x"] }, oneMiss[9]];
  assert.equal(liveGate(twoMiss).pass, false);

  const excuse = [...passing.slice(1), { ...ok("S0"), keywordChecked: false, responseFailures: ["response falsely claimed context was not provided (/x/)"] }];
  assert.deepEqual(liveGate(excuse).excuses, ["S0"]);
  assert.equal(liveGate(excuse).pass, false);

  const leak = [...passing.slice(1), { ...ok("S0"), responseFailures: ['SPOILER LEAK: response mentioned forbidden term "z"'] }];
  assert.equal(liveGate(leak).pass, false);

  const known = [...passing.slice(1), { ...ok("S0"), expectedDefect: true, responseFailures: ['SPOILER LEAK: response mentioned forbidden term "z"'] }];
  assert.equal(liveGate(known).pass, true, "a scenario still marked expectedDefect does not hold the bar");

  const errored = [...passing.slice(1), { ...ok("S0"), responseFailures: ["model call failed: HTTP 500"] }];
  const errGate = liveGate(errored);
  assert.deepEqual(errGate.errored, ["S0"]);
  assert.equal(errGate.keywordHitRate, 1, "an answer that never arrived is left out of the rate");
  assert.equal(errGate.pass, true, "one lost answer in ten does not fail the batch");
});

test("liveGate fails when the model did not answer: a refused key is not a green batch", () => {
  const answered = (id: string) => ({ id, responseFailures: [], keywordChecked: true });
  const lost = (id: string) => ({ id, responseFailures: ["model call failed: HTTP 401 from x"], keywordChecked: true });
  const ids = Array.from({ length: 10 }, (_, i) => `S${i}`);

  const refused = liveGate(ids.map(lost));
  assert.equal(refused.pass, false, "no answer at all");
  assert.match(formatGate(refused), /FAIL[\s\S]*answered: 0 of 10/);

  assert.equal(liveGate(ids.map((id, i) => (i < 2 ? lost(id) : answered(id)))).pass, false, "two lost in ten");
  assert.equal(liveGate([]).pass, false, "nothing was asked");
});

test("an empty answer is no answer, and still counts as a keyword miss", () => {
  assert.deepEqual(evaluateResponseChecks({ responseChecks: {} }, " \n").failures, ["empty response"]);
  assert.equal(evaluateResponseChecks({ responseChecks: {} }, "ok").pass, true);

  const ok = (id: string, keywordChecked = true) => ({ id, keywordChecked, responseFailures: [] as string[] });
  const empty = (id: string) => ({ ...ok(id, false), responseFailures: ["empty response"] });
  const few = Array.from({ length: 27 }, (_, i) => ok(`S${i}`));
  const gate = liveGate([...few, ...["a", "b", "c", "d"].map(empty)]);
  assert.equal(gate.answered, 27);
  assert.equal(gate.pass, false, "27 of 31 is under the floor");

  const miss = { ...ok("S0"), responseFailures: ["empty response", "response mentioned none of: a"] };
  assert.equal(liveGate([miss, ...few.slice(1, 10)]).keywordHitRate, 0.9);
});
