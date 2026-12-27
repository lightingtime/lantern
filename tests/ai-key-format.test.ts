import assert from "node:assert/strict";
import test from "node:test";

import { keyFormatCheck } from "../src/components/settings/ai-key-format.ts";
import { describeAiFailure, type AiServiceFailure } from "../src/utils/aiFailure.ts";
import { aiErrorMessageKey } from "../src/utils/aiError.ts";

test("an Anthropic field takes an API key and names what else was pasted", () => {
  assert.equal(keyFormatCheck("anthropic", "sk-ant-api03-abcdefgh"), null);
  assert.deepEqual(keyFormatCheck("anthropic", "sk-ant-oat01-abcdefgh"), { problem: "loginToken" });
  assert.deepEqual(keyFormatCheck("anthropic", "sk-ant-admin01-abcdefgh"), { problem: "adminKey" });
  assert.deepEqual(keyFormatCheck("anthropic", "sk-proj-abcdefgh"), { problem: "otherService", looksLike: "openai" });
  assert.deepEqual(keyFormatCheck("anthropic", "AIzaSyabcdefgh"), { problem: "unexpected" });
});

test("OpenAI and DeepSeek take sk- keys but not Anthropic's; relays are never checked", () => {
  assert.equal(keyFormatCheck("openai", "sk-proj-abcdefgh"), null);
  assert.equal(keyFormatCheck("deepseek", "sk-0123456789abcdef"), null);
  assert.deepEqual(keyFormatCheck("deepseek", "sk-ant-api03-abcdefgh"), { problem: "otherService", looksLike: "anthropic" });
  assert.equal(keyFormatCheck("custom", "anything-at-all-here"), null);
  assert.equal(keyFormatCheck("ollama", "x"), null);
  // Too short to say anything about yet.
  assert.equal(keyFormatCheck("anthropic", "sk-a"), null);
});

test("Google Gemini takes AQ. and AIza keys and flags other services", () => {
  assert.equal(keyFormatCheck("gemini", "AQ.Ab8RN6AbCdEfGhIjKlMnOpQr"), null);
  assert.equal(keyFormatCheck("gemini", "AIzaSyAbCdEfGhIjKlMnOpQr"), null);
  assert.deepEqual(keyFormatCheck("gemini", "sk-ant-api03-abcdefgh"), { problem: "otherService", looksLike: "anthropic" });
  assert.deepEqual(keyFormatCheck("gemini", "sk-proj-abcdefgh"), { problem: "otherService", looksLike: "openai" });
  assert.deepEqual(keyFormatCheck("gemini", "bad-key-123456"), { problem: "unexpected" });
});

test("a settings check's request failure says which part was refused", () => {
  const service: AiServiceFailure = {
    profileId: "p", label: "Anthropic", provider: "anthropic", model: "claude-x",
    site: "https://api.anthropic.com", kind: "request", status: 400, retryAt: null,
  };
  const line = (extra: Partial<AiServiceFailure>) => describeAiFailure(
    { kind: "request", code: null, services: [{ ...service, ...extra }] },
    { deviceOnline: true, nameOf: () => "Anthropic", aiErrorMessageKey },
  ).lines[0];
  assert.equal(line({ requestReason: "parameter", rejectedParameter: "temperature" }).key, "ai.failure.requestParameter");
  assert.equal(line({ requestReason: "parameter", rejectedParameter: "temperature" }).values.field, "temperature");
  assert.equal(line({ requestReason: "endpoint", status: 404 }).key, "ai.failure.requestEndpoint");
  // A routed request carries neither and reads as before.
  assert.equal(line({}).key, "ai.failure.requestStatus");
});
