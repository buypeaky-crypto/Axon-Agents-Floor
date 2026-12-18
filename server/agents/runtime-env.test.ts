import assert from "node:assert/strict";
import test from "node:test";
import { diagnoseInference, quotaExhausted, readRuntimeEnv } from "./runtime-env.ts";

test("reports key presence without reading a value into the reason", () => {
  const status = diagnoseInference({
    VERCEL: "1",
    AXON_MODEL_PROVIDER: "openrouter",
    AXON_OPENROUTER_MODEL: "openrouter/free",
    OPENROUTER_API_KEY: "sk-or-do-not-print",
  });
  assert.equal(status.configured, true);
  assert.equal(status.openrouterKeyPresent, true);
  assert.equal(status.reason.includes("sk-or"), false);
});

test("does not treat a paid model as configured", () => {
  const status = diagnoseInference({
    AXON_MODEL_PROVIDER: "openrouter",
    AXON_OPENROUTER_MODEL: "openai/gpt-4.1",
    OPENROUTER_API_KEY: "present",
  });
  assert.equal(status.configured, false);
  assert.equal(status.freeRoute, false);
});

test("reads runtime env by name and ignores blank values", () => {
  assert.equal(readRuntimeEnv("OPENROUTER_API_KEY", { OPENROUTER_API_KEY: "  " }), undefined);
  assert.equal(readRuntimeEnv("OPENROUTER_API_KEY", { OPENROUTER_API_KEY: "set" }), "set");
});

test("recognizes free-tier quota failures", () => {
  assert.equal(quotaExhausted("OpenRouter returned HTTP 429: rate limit"), true);
  assert.equal(quotaExhausted("specialist returned an empty brief"), false);
});
