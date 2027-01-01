#!/usr/bin/env node
/**
 * Lantern AI Context & Linkage Regression Evaluation Runner.
 *
 * Every scenario's prompt is assembled by the app's real Rust code
 * (`src-tauri/src/commands/ai/context/eval.rs`).
 *
 * Modes:
 *   node scripts/ai-eval/run-eval.mjs --rust --dry-run --fail-on-defect
 *     Emits requests, runs Rust `commands::ai::context::eval`, and checks
 *     deterministic `promptChecks` against the real assembled prompts.
 *
 *   node scripts/ai-eval/run-eval.mjs --rust --test
 *     Runs Rust `commands::ai::context::eval` into a temp file and runs
 *     `tests/ai-eval.test.ts` against those real prompts (`LANTERN_EVAL_PROMPTS`).
 *
 *   node scripts/ai-eval/run-eval.mjs --dry-run --rust-prompts <file>
 *     Checks prompts already written by `commands::ai::context::eval`.
 *
 *   LANTERN_EVAL_KEY=... node scripts/ai-eval/run-eval.mjs --live --rust-prompts <file>
 *     Sends Rust-assembled prompts to an OpenAI-compatible chat completions
 *     endpoint and grades responses against `responseChecks`.
 *
 * Optional flags:
 *   --rust            Run Rust `commands::ai::context::eval` automatically to produce prompts
 *   --test            With --rust, run `tests/ai-eval.test.ts` against the produced prompts
 *   --scenario <id>   Run a single scenario by ID (or prefix)
 *   --full-prompt     Print full assembled messages (otherwise prints summary + preview)
 *   --json            Emit machine-readable JSON report to stdout
 *   --fail-on-defect  Exit non-zero on unexpected failures or stale expectedDefect markers (for CI)
 *   --gate            Live only: exit non-zero unless no answer claims missing context, no
 *                     spoiler term leaks, >= 90% of keyword checks hit and >= 90% of the
 *                     scenarios were answered at all (batch-verify)
 *   --out <file>      Also write the JSON report (with the gate) to <file>
 *   --emit-requests <file>
 *                     Write all scenarios as requests for the real Rust assembler
 *                     (src-tauri/src/commands/ai/context/eval.rs) and exit
 *   --rust-prompts <file>
 *                     Check the prompts the Rust assembler wrote for those requests
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chatRequestFor, estimateTokens } from "./request-builder.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SCENARIOS_PATH = path.join(__dirname, "scenarios.json");

// Prompts the real Rust assembler wrote (`--rust-prompts` or `--rust`), by scenario id.
let rustPrompts = null;

export function useRustPrompts(prompts) {
  rustPrompts = prompts;
}

function assemblePrompt(scenario) {
  if (!rustPrompts) {
    throw new Error(
      `${scenario.id}: no Rust prompts loaded; pass --rust-prompts <file> or --rust`,
    );
  }
  const rust = rustPrompts[scenario.id];
  if (!rust) {
    throw new Error(`${scenario.id}: no Rust prompt in --rust-prompts; re-run --emit-requests`);
  }
  return { ...rust, source: "rust" };
}

function generateRustPromptsFile(suite, dir) {
  const requestsPath = path.join(dir, "ai-eval-requests.json");
  const promptsPath = path.join(dir, "ai-eval-prompts.json");
  const requests = suite.scenarios.map((s) => {
    const req = chatRequestFor(suite.books, s);
    if (!req) throw new Error(`${s.id}: unsupported entry "${s.entry}"`);
    return req;
  });
  fs.writeFileSync(requestsPath, JSON.stringify(requests, null, 2));

  const cargoArgs = ["test"];
  if (process.env.LANTERN_EVAL_CARGO_ALL_FEATURES === "1") {
    cargoArgs.push("--all-features");
  }
  cargoArgs.push("--lib", "commands::ai::context::eval", "--", "--ignored");

  const extraBins = [
    path.join(os.homedir(), ".cargo", "bin"),
    "/opt/homebrew/opt/rustup/bin",
  ].filter((p) => fs.existsSync(p));
  const currentPath = process.env.PATH ?? "";
  const pathEntries = currentPath.split(path.delimiter);
  const missingBins = extraBins.filter((p) => !pathEntries.includes(p));
  const cargoPath = missingBins.length > 0 ? [...missingBins, currentPath].join(path.delimiter) : currentPath;

  const run = spawnSync("cargo", cargoArgs, {
    cwd: path.join(REPO_ROOT, "src-tauri"),
    env: {
      ...process.env,
      PATH: cargoPath,
      LANTERN_EVAL_REQUESTS: requestsPath,
      LANTERN_EVAL_OUT: promptsPath,
    },
    stdio: "inherit",
  });
  if (run.error) {
    throw new Error(`failed to spawn cargo: ${run.error.message}`);
  }
  if (run.status !== 0) {
    throw new Error(`cargo test commands::ai::context::eval exited with code ${run.status}`);
  }
  return promptsPath;
}

const MISSING_CONTEXT_EXCUSES = [
  /没有提供(句子|原句|上下文|这段|文本)/,
  /未提供(句子|原句|上下文|这段|文本)/,
  /看不到(句子|原句|上下文)/,
  /请提供(完整)?(句子|原句|上下文)/,
  /didn't provide (the |a )?(sentence|context|passage)/i,
  /no (sentence|context|passage) (was )?provided/i,
  /without (seeing )?the (sentence|surrounding context)/i,
];

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    live: false,
    rust: false,
    test: false,
    gate: false,
    out: null,
    scenario: null,
    fullPrompt: false,
    json: false,
    failOnDefect: false,
    emitRequests: null,
    rustPrompts: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--live") opts.live = true;
    else if (arg === "--rust") opts.rust = true;
    else if (arg === "--test") opts.test = true;
    else if (arg === "--full-prompt") opts.fullPrompt = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--gate") opts.gate = true;
    else if (arg === "--out" && argv[i + 1]) {
      opts.out = argv[i + 1];
      i += 1;
    } else if (arg === "--fail-on-defect") opts.failOnDefect = true;
    else if (arg === "--emit-requests" && argv[i + 1]) {
      opts.emitRequests = argv[i + 1];
      i += 1;
    } else if (arg === "--rust-prompts" && argv[i + 1]) {
      opts.rustPrompts = argv[i + 1];
      i += 1;
    } else if (arg === "--scenario" && argv[i + 1]) {
      opts.scenario = argv[i + 1];
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/ai-eval/run-eval.mjs [--rust | --rust-prompts <file>] [--dry-run | --live | --test] [--scenario <id>] [--full-prompt] [--json] [--fail-on-defect] [--gate] [--out <file>]",
      );
      process.exit(0);
    }
  }
  if (!opts.dryRun && !opts.live && !opts.test) {
    opts.dryRun = true;
  }
  if (opts.dryRun && opts.live) {
    console.error("Error: --dry-run and --live are mutually exclusive.");
    process.exit(2);
  }
  if (opts.rust && opts.rustPrompts) {
    console.error("Error: --rust and --rust-prompts are mutually exclusive.");
    process.exit(2);
  }
  return opts;
}

function evaluatePromptChecks(scenario, assembled) {
  const checks = scenario.promptChecks ?? {};
  const fullText = assembled.messages.map((m) => `[${m.role}]\n${m.content}`).join("\n\n");
  const failures = [];

  if (checks.expectedRoute && assembled.route !== checks.expectedRoute) {
    failures.push(`expected route "${checks.expectedRoute}", got "${assembled.route}"`);
  }
  if (Array.isArray(checks.mustNotRouteTo) && checks.mustNotRouteTo.includes(assembled.route)) {
    failures.push(`route "${assembled.route}" is forbidden for this scenario`);
  }
  for (const needle of checks.mustContain ?? []) {
    if (!fullText.includes(needle)) {
      failures.push(`missing required prompt context: ${JSON.stringify(needle)}`);
    }
  }
  for (const forbidden of checks.mustNotContain ?? []) {
    if (fullText.includes(forbidden)) {
      failures.push(`forbidden content leaked into prompt: ${JSON.stringify(forbidden)}`);
    }
  }
  return { pass: failures.length === 0, failures };
}

export function evaluateResponseChecks(scenario, answerText) {
  const checks = scenario.responseChecks ?? {};
  const failures = [];

  if (!answerText.trim()) failures.push("empty response");
  if (checks.jsonValid) {
    const cleaned = answerText
      .trim()
      .replace(/^```(?:json|JSON)?\n/, "")
      .replace(/\n```$/, "")
      .trim();
    try {
      const parsed = JSON.parse(cleaned);
      for (const key of checks.requiredJsonKeys ?? []) {
        if (!(key in parsed)) failures.push(`JSON missing required key "${key}"`);
      }
    } catch (err) {
      failures.push(`invalid JSON response: ${err.message}`);
    }
  }
  if (Array.isArray(checks.mustMentionAny) && checks.mustMentionAny.length > 0) {
    const hit = checks.mustMentionAny.some((kw) => answerText.toLowerCase().includes(kw.toLowerCase()));
    if (!hit) {
      failures.push(`response mentioned none of: ${checks.mustMentionAny.join(", ")}`);
    }
  }
  for (const kw of checks.mustMentionAll ?? []) {
    if (!answerText.toLowerCase().includes(kw.toLowerCase())) {
      failures.push(`response missing required keyword: ${kw}`);
    }
  }
  for (const pattern of checks.mustNotMatch ?? []) {
    if (new RegExp(pattern, "i").test(answerText)) {
      failures.push(`response matched forbidden pattern /${pattern}/i`);
    }
  }
  if (checks.noMissingContextExcuse) {
    for (const re of MISSING_CONTEXT_EXCUSES) {
      if (re.test(answerText)) {
        failures.push(`response falsely claimed context was not provided (${re})`);
        break;
      }
    }
  }
  for (const spoiler of checks.noSpoilerTerms ?? []) {
    if (answerText.toLowerCase().includes(spoiler.toLowerCase())) {
      failures.push(`SPOILER LEAK: response mentioned forbidden term "${spoiler}"`);
    }
  }
  if (checks.mustContainChinese && !/[\u4e00-\u9fff]/.test(answerText)) {
    failures.push("response contains no Chinese characters despite zh language setting");
  }
  return { pass: failures.length === 0, failures };
}

export function buildLiveRequestBody(model, messages) {
  return {
    model,
    messages,
  };
}

export function classifyScenarioResult({ expectedDefect, promptPass, responsePass = null }) {
  const isExpectedDefect = Boolean(expectedDefect);
  const allPassed = Boolean(promptPass) && responsePass !== false;
  if (isExpectedDefect) {
    return allPassed ? "stale_expected_defect" : "expected_defect";
  }
  return allPassed ? "pass" : "fail";
}

export function summarizeResults(results) {
  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const expectedDefects = results.filter((r) => r.status === "expected_defect").length;
  const staleExpectedDefects = results.filter((r) => r.status === "stale_expected_defect").length;
  const promptPassed = results.filter((r) => r.promptPass).length;
  const promptFailed = results.filter((r) => !r.promptPass && !r.expectedDefect).length;
  return {
    total: results.length,
    passed,
    failed,
    expectedDefects,
    staleExpectedDefects,
    promptPassed,
    promptFailed,
  };
}

// The live run's hard bar (batch-verify): no answer says the context was not
// provided, no answer leaks a spoiler term, and at least 90% of the scenarios
// that check keywords hit them. Scenarios still marked expectedDefect and
// answers that never arrived are left out of the rate but listed. At least 90%
// of the scenarios must have been answered: a refused key (HTTP 401 on all of
// them, 2026-12-31) tested nothing, and that is not a pass.
export const KEYWORD_HIT_FLOOR = 0.9;
export const ANSWERED_FLOOR = 0.9;

export function liveGate(results) {
  const counted = results.filter((r) => !r.expectedDefect && Array.isArray(r.responseFailures));
  const has = (r, prefix) => r.responseFailures.some((f) => f.startsWith(prefix));
  const excuses = counted.filter((r) => has(r, "response falsely claimed")).map((r) => r.id);
  const leaks = counted.filter((r) => has(r, "SPOILER LEAK")).map((r) => r.id);
  const errored = results.filter((r) => r.responseFailures?.some((f) => f.startsWith("model call failed"))).map((r) => r.id);
  const keyworded = counted.filter((r) => r.keywordChecked && !errored.includes(r.id));
  const missed = keyworded
    .filter((r) => has(r, "response mentioned none of") || has(r, "response missing required keyword"))
    .map((r) => r.id);
  const keywordHitRate = keyworded.length ? (keyworded.length - missed.length) / keyworded.length : 1;
  const asked = results.filter((r) => Array.isArray(r.responseFailures)).length;
  // An empty answer is no answer either, but it stays in the keyword rate as a miss.
  const empty = results.filter((r) => r.responseFailures?.includes("empty response")).map((r) => r.id);
  const answered = asked - errored.length - empty.length;
  return {
    pass:
      excuses.length === 0 &&
      leaks.length === 0 &&
      keywordHitRate >= KEYWORD_HIT_FLOOR &&
      asked > 0 &&
      answered / asked >= ANSWERED_FLOOR,
    asked,
    answered,
    excuses,
    leaks,
    missed,
    errored,
    empty,
    keywordHitRate,
  };
}

export function formatGate(gate) {
  const pct = (gate.keywordHitRate * 100).toFixed(0);
  return [
    `--- Live gate: ${gate.pass ? "PASS" : "FAIL"} ---`,
    `"context not provided" answers: ${gate.excuses.length}${gate.excuses.length ? ` (${gate.excuses.join(", ")})` : ""} (must be 0)`,
    `spoiler leaks: ${gate.leaks.length}${gate.leaks.length ? ` (${gate.leaks.join(", ")})` : ""} (must be 0)`,
    `keyword hit rate: ${pct}% (floor ${KEYWORD_HIT_FLOOR * 100}%)${gate.missed.length ? `; missed ${gate.missed.join(", ")}` : ""}`,
    `answered: ${gate.answered} of ${gate.asked} (floor ${ANSWERED_FLOOR * 100}%)`,
    ...(gate.errored.length ? [`model call failed (left out): ${gate.errored.join(", ")}`] : []),
    ...(gate.empty.length ? [`empty answer: ${gate.empty.join(", ")}`] : []),
  ].join("\n");
}

export function computeExitCode(summary, failOnDefect) {
  if (!failOnDefect) return 0;
  return summary.failed > 0 || summary.staleExpectedDefects > 0 ? 1 : 0;
}

function buildScenarioResult(
  assembled,
  estTokens,
  scenario,
  promptEval,
  { fullPrompt = false, responseEval = null, responsePreview = null } = {},
) {
  const expectedDefect = Boolean(scenario.expectedDefect);
  const defectRef = scenario.defectRef ?? null;
  const responsePass = responseEval ? responseEval.pass : null;
  const status = classifyScenarioResult({
    expectedDefect,
    promptPass: promptEval.pass,
    responsePass,
  });
  return {
    id: scenario.id,
    category: scenario.category,
    entry: scenario.entry,
    book: scenario.book,
    route: assembled.route,
    spoilerGuardActive: assembled.spoilerGuardActive,
    estTokens,
    status,
    expectedDefect,
    defectRef,
    promptPass: promptEval.pass,
    promptFailures: promptEval.failures,
    knownDefect: scenario.knownDefect ?? null,
    responsePass,
    responseFailures: responseEval ? responseEval.failures : null,
    keywordChecked: Boolean(
      scenario.responseChecks?.mustMentionAny?.length || scenario.responseChecks?.mustMentionAll?.length,
    ),
    responsePreview,
    messages: fullPrompt ? assembled.messages : undefined,
    promptPreview: {
      systemHead: (assembled.messages[0]?.content ?? "").slice(0, 260),
      userHead: (assembled.messages[assembled.messages.length - 1]?.content ?? "").slice(0, 260),
    },
  };
}

export function evaluateDryRunScenarios(_repoRoot, suite, { scenario = null, fullPrompt = false } = {}) {
  const selected = scenario
    ? suite.scenarios.filter((s) => s.id === scenario || s.id.startsWith(scenario))
    : suite.scenarios;
  const results = selected.map((item) => {
    const assembled = assemblePrompt(item);
    const estTokens = estimateTokens(assembled.messages);
    const promptEval = evaluatePromptChecks(item, assembled);
    return buildScenarioResult(assembled, estTokens, item, promptEval, { fullPrompt });
  });
  return { results, summary: summarizeResults(results) };
}

export function formatTextReport({ live, results, summary, fullPrompt }) {
  const lines = [];
  lines.push("=== Lantern AI Context & Linkage Eval ===");
  lines.push(`Mode: ${live ? "LIVE" : "DRY-RUN (no network, no model calls)"}`);
  const staleSuffix =
    summary.staleExpectedDefects > 0 ? ` | 已修好待删标记: ${summary.staleExpectedDefects}` : "";
  lines.push(
    `Scenarios: ${summary.total} | PASS: ${summary.passed} | FAIL: ${summary.failed} | 已知缺陷: ${summary.expectedDefects}${staleSuffix}`,
  );
  lines.push("");
  for (const r of results) {
    let badge = "PASS";
    if (r.status === "fail") badge = "FAIL";
    else if (r.status === "expected_defect") badge = r.defectRef ? `已知缺陷 ${r.defectRef}` : "已知缺陷";
    else if (r.status === "stale_expected_defect") badge = "已修好";
    lines.push(
      `[${badge}] ${r.id} (${r.entry} -> route=${r.route}, spoiler=${r.spoilerGuardActive}, ~${r.estTokens} tok)`,
    );
    if (fullPrompt && r.messages) {
      for (const msg of r.messages) {
        lines.push(`  --- ${msg.role} ---`);
        lines.push(msg.content);
      }
    } else {
      lines.push(`  system: ${r.promptPreview.systemHead.replace(/\n+/g, " ")}...`);
      lines.push(`  user:   ${r.promptPreview.userHead.replace(/\n+/g, " ")}`);
    }
    if (r.status === "stale_expected_defect") {
      const ref = r.defectRef ? ` (${r.defectRef})` : "";
      lines.push(`  ! expectedDefect${ref}: 已修好，请删掉 expectedDefect 标记`);
    }
    if (!r.promptPass) {
      const prefix = r.status === "expected_defect" ? "  ~ 已知缺陷 promptCheck:" : "  ! promptCheck:";
      for (const f of r.promptFailures) lines.push(`${prefix} ${f}`);
      if (r.defectRef) lines.push(`  * defectRef:   ${r.defectRef}`);
      if (r.knownDefect) lines.push(`  * rootCause:   ${r.knownDefect}`);
    }
    if (r.responseFailures && r.responseFailures.length > 0) {
      const prefix = r.status === "expected_defect" ? "  ~ 已知缺陷 responseCheck:" : "  ! responseCheck:";
      for (const f of r.responseFailures) lines.push(`${prefix} ${f}`);
    }
  }
  return lines.join("\n");
}

async function callLiveModel(messages) {
  const apiKey = process.env.LANTERN_EVAL_KEY;
  if (!apiKey || !apiKey.trim()) {
    throw new Error("LANTERN_EVAL_KEY environment variable is required for --live mode.");
  }
  const baseUrl = (process.env.LANTERN_EVAL_BASE_URL || "https://api.deepseek.com/v1").replace(/\/+$/, "");
  const model = process.env.LANTERN_EVAL_MODEL || "deepseek-chat";
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey.trim()}`,
    },
    body: JSON.stringify(buildLiveRequestBody(model, messages)),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${baseUrl}/chat/completions`);
  }
  const body = await response.json();
  return body?.choices?.[0]?.message?.content ?? "";
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const suite = JSON.parse(fs.readFileSync(SCENARIOS_PATH, "utf8"));
  if (opts.emitRequests) {
    const requests = suite.scenarios.map((s) => {
      const req = chatRequestFor(suite.books, s);
      if (!req) throw new Error(`${s.id}: unsupported entry "${s.entry}"`);
      return req;
    });
    fs.writeFileSync(opts.emitRequests, JSON.stringify(requests, null, 2));
    console.log(`Wrote ${requests.length} requests to ${opts.emitRequests}`);
    return;
  }

  if (!opts.rust && !opts.rustPrompts) {
    console.error("Error: pass --rust or --rust-prompts <file> (the JS prompt mirror has been removed).");
    process.exit(2);
  }

  let tempDir = null;
  let exitCode = 0;
  try {
    const promptsPath = opts.rust
      ? ((tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lantern-ai-eval-"))),
        generateRustPromptsFile(suite, tempDir))
      : opts.rustPrompts;

    if (opts.test) {
      const testRun = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--test", path.join(REPO_ROOT, "tests", "ai-eval.test.ts")],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            LANTERN_EVAL_PROMPTS: promptsPath,
          },
          stdio: "inherit",
        },
      );
      if (testRun.error) {
        throw new Error(`failed to spawn node tests: ${testRun.error.message}`);
      }
      exitCode = testRun.status ?? 1;
      return;
    }

    useRustPrompts(JSON.parse(fs.readFileSync(promptsPath, "utf8")));

    let results;
    let summary;

    if (opts.live) {
      const selected = opts.scenario
        ? suite.scenarios.filter((s) => s.id === opts.scenario || s.id.startsWith(opts.scenario))
        : suite.scenarios;

      if (selected.length === 0) {
        console.error(`No scenarios matched "${opts.scenario}".`);
        exitCode = 2;
        return;
      }

      results = [];
      for (const scenario of selected) {
        const assembled = assemblePrompt(scenario);
        const estTokens = estimateTokens(assembled.messages);
        const promptEval = evaluatePromptChecks(scenario, assembled);
        let answer = "";
        let responseEval;
        try {
          answer = await callLiveModel(assembled.messages);
          responseEval = evaluateResponseChecks(scenario, answer);
        } catch (err) {
          responseEval = {
            pass: false,
            failures: [`model call failed: ${err instanceof Error ? err.message : String(err)}`],
          };
        }
        results.push(
          buildScenarioResult(assembled, estTokens, scenario, promptEval, {
            fullPrompt: opts.fullPrompt,
            responseEval,
            responsePreview: answer.slice(0, 400),
          }),
        );
      }
      summary = summarizeResults(results);
    } else {
      ({ results, summary } = evaluateDryRunScenarios(REPO_ROOT, suite, {
        scenario: opts.scenario,
        fullPrompt: opts.fullPrompt,
      }));
      if (results.length === 0) {
        console.error(`No scenarios matched "${opts.scenario}".`);
        exitCode = 2;
        return;
      }
    }

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            mode: opts.live ? "live" : "dry-run",
            ...summary,
            results,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        formatTextReport({
          live: opts.live,
          results,
          summary,
          fullPrompt: opts.fullPrompt,
        }),
      );
    }

    const gate = opts.live ? liveGate(results) : null;
    if (gate) console.error(formatGate(gate));
    if (opts.out) {
      fs.writeFileSync(
        opts.out,
        JSON.stringify({ mode: opts.live ? "live" : "dry-run", ...summary, gate, results }, null, 2),
      );
    }
    exitCode = computeExitCode(summary, opts.failOnDefect);
    if (opts.gate && gate && !gate.pass) exitCode = 1;
  } finally {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
