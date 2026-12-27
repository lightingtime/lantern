import assert from "node:assert/strict";
import test from "node:test";
import en from "../src/i18n/en.json" with { type: "json" };
import zh from "../src/i18n/zh.json" with { type: "json" };
import type { AiEffortHints } from "../src/components/settings/ai-profile.ts";
import {
  buildEffortControl,
  classifyModelOffline,
  inferOfflineEffortHints,
  recommendedEffortForRole,
  toStoredEffort,
} from "../src/components/settings/ai-reasoning.ts";

function makeT(dict: Record<string, string>) {
  return (key: string, opts?: Record<string, unknown>) => {
    let text = dict[key] ?? (typeof opts?.defaultValue === "string" ? opts.defaultValue : key);
    if (opts) {
      for (const [k, v] of Object.entries(opts)) {
        if (k === "defaultValue") continue;
        text = text.replaceAll(`{{${k}}}`, String(v));
      }
    }
    return text;
  };
}

const tZh = makeT(zh as Record<string, string>);
const tEn = makeT(en as Record<string, string>);

test("ordinary non-reasoning and fixed single-tier models hide the thinking control completely (0 placeholder)", () => {
  const hiddenCases: [string, string][] = [
    ["openai", "gpt-4o"],
    ["openai", "gpt-4o-mini"],
    ["openai", "gpt-4.1"],
    ["anthropic", "claude-3-5-sonnet-20241022"],
    ["deepseek", "deepseek-chat"],
    ["custom", "qwen-plus"],
    ["custom", "qwen-max"],
    ["custom", "qwen-turbo"],
    ["custom", "gemini-2.0-flash"],
    ["deepseek", "deepseek-reasoner"],
    ["custom", "deepseek/deepseek-r1-0528"],
    ["custom", "qwq-32b"],
  ];

  for (const [provider, model] of hiddenCases) {
    const hints = inferOfflineEffortHints(provider, null, model);
    assert.equal(hints.supported, false, `${model} should not be supported`);
    assert.deepEqual(hints.options, [], `${model} should expose no effort options`);

    const control = buildEffortControl({ hints, currentEffort: null, roles: ["lookup"], t: tZh });
    assert.equal(control.visible, false, `${model} must render 0 placeholder`);
    assert.deepEqual(control.options, [], `${model} must render 0 pills`);
  }
});

test("hybrid models surface real Off + level pills with reading-scenario recommended badge", () => {
  for (const [provider, model] of [
    ["anthropic", "claude-3-7-sonnet-20250219"],
    ["anthropic", "claude-sonnet-4-5-20250929"],
    ["anthropic", "claude-opus-4-6"],
    ["custom", "models/gemini-2.5-flash"],
    ["custom", "google/gemini-3-flash-preview"],
    ["custom", "qwen3-32b"],
  ]) {
    const hints = inferOfflineEffortHints(provider, null, model);
    assert.equal(hints.source, "catalog", model);
    assert.equal(hints.supported, true, model);

    // General / lookup reading slot recommends Off (关闭（推荐）)
    const fast = buildEffortControl({ hints, currentEffort: null, roles: ["discussion", "lookup"], t: tZh });
    assert.equal(fast.visible, true);
    assert.equal(fast.recommended, "none");
    assert.equal(fast.value, "none");
    assert.deepEqual(
      fast.options.map((o) => o.value),
      ["none", "low", "medium", "high", "default"],
    );
    assert.equal(fast.options[0].label, "关闭（推荐）");
    assert.equal(fast.options[4].label, "跟随默认");

    // Dedicated deep discussion slot recommends Low (低（推荐）)
    const deep = buildEffortControl({ hints, currentEffort: null, roles: ["discussion"], t: tZh });
    assert.equal(deep.recommended, "low");
    assert.equal(deep.value, "low");
    assert.equal(deep.options[1].label, "低（推荐）");
  }
});

test("toggle-only hybrid models converge to honest Off / On pills without fake low/medium/high", () => {
  for (const [provider, model] of [
    ["custom", "glm-4.5"],
    ["custom", "doubao-seed-1-6-250615"],
    ["ollama", "qwen3:8b"],
  ]) {
    const hints = inferOfflineEffortHints(provider, null, model);
    const fast = buildEffortControl({ hints, currentEffort: null, roles: ["lookup"], t: tZh });
    assert.equal(fast.visible, true, model);
    assert.deepEqual(fast.options.map((o) => o.value), ["none", "enabled", "default"], model);
    assert.equal(fast.options[0].label, "关闭（推荐）", model);
    assert.equal(fast.options[1].label, "开启", model);
    assert.equal(fast.value, "none", model);

    const deep = buildEffortControl({ hints, currentEffort: null, roles: ["discussion"], t: tEn });
    assert.equal(deep.recommended, "enabled", model);
    assert.equal(deep.value, "enabled", model);
    assert.equal(deep.options[1].label, "On (Rec.)", model);
  }
});

test("pure reasoning models NEVER render a fake Off button and recommend Low", () => {
  for (const [provider, model, expected] of [
    ["openai", "o1", ["low", "medium", "high", "default"]],
    ["openai", "o3-mini", ["low", "medium", "high", "default"]],
    ["openai", "o4-mini", ["low", "medium", "high", "default"]],
    ["openai", "gpt-5", ["low", "medium", "high", "default"]],
    ["custom", "gemini-2.5-pro", ["low", "medium", "high", "default"]],
    ["gemini", "gemini-3.8-flash", ["low", "medium", "high", "default"]],
    ["gemini", "gemini-4-hydrogen", ["low", "medium", "high", "default"]],
    ["custom", "x-ai/grok-3-mini", ["low", "high", "default"]],
  ] as const) {
    const hints = inferOfflineEffortHints(provider, null, model);
    assert.equal(classifyModelOffline(provider, null, model).category, "pure_reasoning", model);

    const control = buildEffortControl({ hints, currentEffort: null, roles: ["lookup"], t: tZh });
    assert.equal(control.visible, true, model);
    assert.deepEqual(control.options.map((o) => o.value), expected, model);
    assert.equal(control.options.some((o) => o.value === "none"), false, `${model} must never render Off`);
    assert.equal(control.recommended, "low", model);
    assert.equal(control.value, "low", model);
    assert.equal(control.options[0].label, "低（推荐）", model);
  }
});

test("explicit user selection and follow-default storage preserve exact intent", () => {
  const hints: AiEffortHints = {
    options: ["none", "low", "medium", "high"],
    updated_at: 123,
    source: "service",
    supported: true,
  };
  assert.equal(recommendedEffortForRole(hints, ["lookup"]), "none");
  assert.equal(toStoredEffort("default", "none"), "default");
  assert.equal(toStoredEffort("high", "none"), "high");
  assert.equal(toStoredEffort("none", "none"), "none");

  const chosenDefault = buildEffortControl({
    hints,
    currentEffort: "default",
    roles: ["lookup"],
    t: tZh,
  });
  assert.equal(chosenDefault.value, "default");
  assert.equal(chosenDefault.options[0].label, "关闭（推荐）");

  // Unknown custom model (generic) does not fabricate a recommendation
  const genericHints = inferOfflineEffortHints("custom", "https://my-proxy.example/v1", "my-custom-model");
  assert.equal(genericHints.source, "generic");
  const genericControl = buildEffortControl({
    hints: genericHints,
    currentEffort: null,
    roles: ["lookup"],
    t: tZh,
  });
  assert.equal(genericControl.recommended, null);
  assert.equal(genericControl.value, "default");
  assert.equal(toStoredEffort("default", null), null);
});
